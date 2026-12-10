// Sites (DECISIONS.md D84; src/sites/agent.ts): zc8 installs managed from here, each run by its zc-agent.
//
//   POST /api/sites/enroll                       the zc-agent, once: one-time code + its public NKey (+ the code
//                                                signed with it) -> its site id and how to reach NATS
//   POST /api/sites/boot                         the zc-agent, every start: a signed timestamp -> how to reach NATS
//   PUT  /api/sites/backfill?from&to             the zc-agent: a signed catch-up file (Parquet) for the lake (D96)
//   /api/platform/sites[...]                     platform admins: every site, any org; releases; canaries
//   /api/orgs/:org/sites[...]                    org owners/admins on a plan with `sites` (Enterprise): their own
//     GET    ""                                  list (+ the releases they may approve)
//     POST   ""                                  new site -> its one-time enrollment code (shown once)
//     GET    /:id                                one site: status, updates, commands, events
//     PATCH  /:id                                name, description, enabled, channel, autoUpdate, window, pin (+ canary: platform)
//     POST   /:id/enroll-code                    a new code (reset: also forget the enrolled key -- re-enroll)
//     POST   /:id/updates                        approve a release for the site { version, now? }
//     POST   /:id/updates/:uid/cancel            cancel one that hasn't started
//     POST   /:id/commands                       queue a command { command, args? } (delivered when online)
//     DELETE /:id
//   GET/POST /api/platform/sites/releases, POST /api/platform/sites/releases/:id/withdraw
import { Elysia, t } from "elysia";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { createHash, randomBytes } from "node:crypto";
import { ownerDb as db } from "../db/client";
import { organization } from "../db/auth/schema";
import { backfillFiles, commands, events, releases, siteDevices, sites, updates, SITE_CHANNELS, SITE_COMMANDS, SITE_KINDS, type Site, type SiteShare, type SiteWindow } from "../db/sites/schema";
import { devices } from "../db/schema";
import { orgApps } from "../db/projects/schema";
import { requireOrgAdmin } from "../access/org-admin";
import { requirePlatformAdmin } from "./platform";
import { getOrgLimits } from "../billing/limits";
import { oneOf } from "../lib/one-of";
import { setting } from "../settings/store";
import { natsAvailable } from "../lib/nats";
import { natsWsUrl } from "../lib/public-url";
import { verifyNkeySignature } from "../sites/crypto";
import { compareVersions, openEnvelope, releaseKeys, SITE_PROTOCOL, SITE_PROTOCOL_MIN } from "../sites/releases";
import { approveUpdate, deliverCommands, hex, pushSiteConfig, SITE_OFFLINE_AFTER_S, siteEvent } from "../sites/agent";

type Set = { status?: number | string };
type Scope = { orgId: string | null; userId: string; platform: boolean };

const fail = (set: Set, status: number, error: string) => ((set.status = status), { error });
const BACKFILL_MAX_BYTES = 64 << 20;
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const ENROLL_TTL_MS = 24 * 3600_000;
const B32 = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O, 1/I: read aloud or typed on a console

function newCode() {
  const bytes = randomBytes(16);
  const chars = Array.from(bytes, (b) => B32[b % 32]).join(""); // 80 bits
  return `ZSE-${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}-${chars.slice(12, 16)}`;
}
const normCode = (c: string) => c.toUpperCase().replace(/[^A-Z0-9]/g, "");

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function view(s: Site, orgSlug: string | undefined, latest: string | null) {
  const state = !s.enabled ? "disabled" : !s.publicKey ? "never" : s.agentState === "online" ? "online" : "offline";
  return {
    id: s.id,
    org: orgSlug ?? null,
    name: s.name,
    description: s.description,
    kind: s.kind,
    share: s.share,
    enabled: s.enabled,
    enrolled: !!s.publicKey,
    enrollPending: !s.publicKey && !!s.enrollCodeHash && (s.enrollExpiresAt?.getTime() ?? 0) > Date.now(),
    enrollExpiresAt: s.enrollExpiresAt,
    state,
    lastSeenAt: s.lastSeenAt,
    version: s.agentVersion,
    latest,
    drift: !!(latest && s.agentVersion && compareVersions(latest, s.agentVersion) > 0),
    status: s.status,
    channel: s.channel,
    autoUpdate: s.autoUpdate,
    window: s.window,
    pinnedVersion: s.pinnedVersion,
    canary: s.canary,
    apps: s.apps,
    configApplied: s.configApplied,
    createdAt: s.createdAt,
  };
}

async function latestByChannel() {
  const rels = (await db.select({ version: releases.version, channel: releases.channel }).from(releases).where(eq(releases.withdrawn, false))).sort((a, b) => compareVersions(b.version, a.version));
  return { stable: rels.find((r) => r.channel === "stable")?.version ?? null, beta: rels[0]?.version ?? null };
}

const windowSchema = t.Object({
  days: t.Array(t.Integer({ minimum: 0, maximum: 6 }), { maxItems: 7 }),
  start: t.String({ pattern: "^([01]\\d|2[0-3]):[0-5]\\d$" }),
  hours: t.Number({ minimum: 1, maximum: 24 }),
  tz: t.String({ minLength: 1, maxLength: 64 }),
});

function validTz(tz: string) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

// The NATS address sites dial and the zero-permission sentinel creds that route their login to nats-auth
// (the same ones TV agents get). null = NATS isn't set up on this platform.
function siteNatsBoot() {
  const sentinelCreds = setting("nats.sentinelCreds");
  if (!natsAvailable() || !sentinelCreds) return null;
  return { url: setting("sites.natsUrl") || setting("nats.displayUrl") || natsWsUrl(), sentinelCreds };
}

function sitesRoutesFor(base: string, guard: (request: Request, set: Set, params: Record<string, string>) => Promise<Scope | { error: string }>) {
  // one site the scope may see
  async function load(s: Scope, id: string) {
    if (!UUID.test(id)) return null;
    const [row] = await db.select().from(sites).where(eq(sites.id, id));
    if (!row || (!s.platform && row.organizationId !== s.orgId)) return null;
    return row;
  }
  return new Elysia()
    .get(base, async ({ request, set, params }) => {
      const s = await guard(request, set, params as Record<string, string>);
      if ("error" in s) return s;
      const rows = await db.select().from(sites).where(s.platform ? undefined : eq(sites.organizationId, s.orgId!)).orderBy(asc(sites.name));
      const orgs = await db.select({ id: organization.id, slug: organization.slug }).from(organization);
      const slug = new Map(orgs.map((o) => [o.id, o.slug]));
      const latest = await latestByChannel();
      const rels = (await db.select({ id: releases.id, version: releases.version, channel: releases.channel, body: releases.body, withdrawn: releases.withdrawn, createdAt: releases.createdAt }).from(releases)).sort((a, b) => compareVersions(b.version, a.version));
      const open = rows.length ? await db.select().from(updates).where(and(inArray(updates.siteId, rows.map((r) => r.id)), inArray(updates.state, ["approved", "waiting", "applying"]))) : [];
      return {
        sites: rows.map((r) => ({ ...view(r, slug.get(r.organizationId), latest[r.channel]), update: open.find((u) => u.siteId === r.id) ?? null })),
        releases: rels.slice(0, 30).map((r) => ({ id: r.id, version: r.version, channel: r.channel, withdrawn: r.withdrawn, migrations: r.body.migrations, notes: r.body.notes ?? null, protocol: r.body.protocol, createdAt: r.createdAt })),
        orgs: s.platform ? orgs.map((o) => o.slug).sort() : undefined,
        platform: s.platform,
        protocol: { min: SITE_PROTOCOL_MIN, max: SITE_PROTOCOL },
        offlineAfterS: SITE_OFFLINE_AFTER_S,
      };
    })
    .post(
      base,
      async ({ request, set, params, body }) => {
        const s = await guard(request, set, params as Record<string, string>);
        if ("error" in s) return s;
        let orgId = s.orgId;
        if (s.platform) {
          const [o] = await db.select({ id: organization.id }).from(organization).where(eq(organization.slug, body.org ?? ""));
          if (!o) return fail(set, 400, "choose the organization the site belongs to");
          orgId = o.id;
        }
        const code = newCode();
        const [row] = await db
          .insert(sites)
          .values({ organizationId: orgId!, name: body.name.trim(), description: body.description?.trim() || null, kind: body.kind ?? "site", enrollCodeHash: sha256(normCode(code)), enrollExpiresAt: new Date(Date.now() + ENROLL_TTL_MS), createdBy: s.userId })
          .returning();
        await siteEvent(row!, "config", { created: true }, s.userId);
        return { id: row!.id, code, expiresAt: row!.enrollExpiresAt };
      },
      { body: t.Object({ name: t.String({ minLength: 1, maxLength: 80 }), description: t.Optional(t.String({ maxLength: 500 })), org: t.Optional(t.String()), kind: t.Optional(oneOf(SITE_KINDS)) }) },
    )
    .get(`${base}/:id`, async ({ request, set, params }) => {
      const s = await guard(request, set, params as Record<string, string>);
      if ("error" in s) return s;
      const row = await load(s, params.id);
      if (!row) return fail(set, 404, "not found");
      const [o] = await db.select({ slug: organization.slug }).from(organization).where(eq(organization.id, row.organizationId));
      const latest = await latestByChannel();
      return {
        site: view(row, o?.slug, latest[row.channel]),
        updates: await db.select().from(updates).where(eq(updates.siteId, row.id)).orderBy(desc(updates.approvedAt)).limit(20),
        commands: await db.select().from(commands).where(eq(commands.siteId, row.id)).orderBy(desc(commands.createdAt)).limit(20),
        events: await db.select().from(events).where(eq(events.siteId, row.id)).orderBy(desc(events.at)).limit(60),
      };
    })
    .patch(
      `${base}/:id`,
      async ({ request, set, params, body }) => {
        const s = await guard(request, set, params as Record<string, string>);
        if ("error" in s) return s;
        const row = await load(s, params.id);
        if (!row) return fail(set, 404, "not found");
        if (body.canary !== undefined && !s.platform) return fail(set, 403, "only platform admins choose canary sites");
        if (body.window && !validTz(body.window.tz)) return fail(set, 400, "unknown time zone");
        if (body.window && !body.window.days.length) return fail(set, 400, "the maintenance window needs at least one day");
        if (body.pinnedVersion) {
          const [r] = await db.select({ id: releases.id }).from(releases).where(eq(releases.version, body.pinnedVersion));
          if (!r) return fail(set, 400, "no such release");
        }
        const patch: Partial<typeof sites.$inferInsert> = { updatedAt: new Date() };
        if (body.name !== undefined) patch.name = body.name.trim();
        if (body.description !== undefined) patch.description = body.description.trim() || null;
        if (body.enabled !== undefined) patch.enabled = body.enabled;
        if (body.channel !== undefined) patch.channel = body.channel;
        if (body.autoUpdate !== undefined) patch.autoUpdate = body.autoUpdate;
        if (body.window !== undefined) patch.window = { ...body.window, days: [...new Set(body.window.days)].sort() } as SiteWindow;
        if (body.pinnedVersion !== undefined) patch.pinnedVersion = body.pinnedVersion || null;
        if (body.canary !== undefined) patch.canary = body.canary;
        if (body.share !== undefined) {
          if (row.kind !== "peer") return fail(set, 400, "only a peer platform has a share setting");
          if (body.share.scope === "devices" && !body.share.devices?.length) return fail(set, 400, "name at least one device the peer shares");
          patch.share = { scope: body.share.scope, ...(body.share.scope === "devices" ? { devices: [...new Set(body.share.devices!.map((d) => d.replaceAll("-", "").toLowerCase()))] } : {}) } as SiteShare;
        }
        if (body.apps !== undefined) {
          const installed = new Set((await db.select({ slug: orgApps.appSlug }).from(orgApps).where(eq(orgApps.organizationId, row.organizationId))).map((r) => r.slug));
          const bad = body.apps.filter((a) => !installed.has(a));
          if (bad.length) return fail(set, 400, `not installed for the organization: ${bad.join(", ")}`);
          patch.apps = [...new Set(body.apps)].sort();
        }
        await db.update(sites).set(patch).where(eq(sites.id, row.id));
        if (body.enabled !== undefined && body.enabled !== row.enabled) await siteEvent(row, body.enabled ? "enabled" : "disabled", {}, s.userId);
        const changed = Object.keys(body).filter((k) => k !== "enabled");
        if (changed.length) await siteEvent(row, "config", { changed }, s.userId);
        await pushSiteConfig(row.id);
        return { ok: true };
      },
      {
        body: t.Object({
          name: t.Optional(t.String({ minLength: 1, maxLength: 80 })),
          description: t.Optional(t.String({ maxLength: 500 })),
          enabled: t.Optional(t.Boolean()),
          channel: t.Optional(oneOf(SITE_CHANNELS)),
          autoUpdate: t.Optional(t.Boolean()),
          window: t.Optional(windowSchema),
          pinnedVersion: t.Optional(t.String({ maxLength: 40 })),
          canary: t.Optional(t.Boolean()),
          apps: t.Optional(t.Array(t.String({ maxLength: 40 }), { maxItems: 60 })),
          share: t.Optional(t.Object({ scope: oneOf(["all", "public", "devices"] as const), devices: t.Optional(t.Array(t.String({ pattern: "^[0-9a-fA-F-]{32,36}$" }), { maxItems: 1000 })) })),
        }),
      },
    )
    .post(
      `${base}/:id/enroll-code`,
      async ({ request, set, params, body }) => {
        const s = await guard(request, set, params as Record<string, string>);
        if ("error" in s) return s;
        const row = await load(s, params.id);
        if (!row) return fail(set, 404, "not found");
        if (row.publicKey && !body.reset) return fail(set, 409, "the site is enrolled: reset its key to enroll it again");
        const code = newCode();
        const expiresAt = new Date(Date.now() + ENROLL_TTL_MS);
        await db
          .update(sites)
          .set({ enrollCodeHash: sha256(normCode(code)), enrollExpiresAt: expiresAt, ...(body.reset ? { publicKey: null, enrolledAt: null, agentState: null } : {}), updatedAt: new Date() })
          .where(eq(sites.id, row.id));
        if (body.reset && row.publicKey) await siteEvent(row, "key_reset", {}, s.userId);
        return { code, expiresAt };
      },
      { body: t.Object({ reset: t.Optional(t.Boolean()) }) },
    )
    .post(
      `${base}/:id/updates`,
      async ({ request, set, params, body }) => {
        const s = await guard(request, set, params as Record<string, string>);
        if ("error" in s) return s;
        const row = await load(s, params.id);
        if (!row) return fail(set, 404, "not found");
        if (!row.publicKey) return fail(set, 409, "the site isn't enrolled yet");
        if (row.kind === "peer") return fail(set, 400, "a peer platform updates itself: it takes no releases from here");
        const [rel] = await db.select().from(releases).where(eq(releases.version, body.version));
        if (!rel || rel.withdrawn) return fail(set, 400, "no such release");
        if (rel.channel === "beta" && row.channel !== "beta") return fail(set, 400, "a beta release needs the site on the beta channel");
        const proto = row.status?.protocol;
        if (proto !== undefined && proto < rel.body.protocol.min - 2) return fail(set, 400, `the site speaks protocol ${proto}; this release needs ${rel.body.protocol.min - 2} or newer -- update to an intermediate release first`);
        const u = await approveUpdate(row, rel.version, { now: body.now ?? false, actor: s.userId });
        return { id: u.id };
      },
      { body: t.Object({ version: t.String({ maxLength: 40 }), now: t.Optional(t.Boolean()) }) },
    )
    .post(`${base}/:id/updates/:uid/cancel`, async ({ request, set, params }) => {
      const s = await guard(request, set, params as Record<string, string>);
      if ("error" in s) return s;
      const row = await load(s, params.id);
      if (!row || !UUID.test(params.uid)) return fail(set, 404, "not found");
      const done = await db
        .update(updates)
        .set({ state: "canceled", finishedAt: new Date(), step: "canceled" })
        .where(and(eq(updates.id, params.uid), eq(updates.siteId, row.id), inArray(updates.state, ["approved", "waiting"])))
        .returning({ id: updates.id, version: updates.version });
      if (!done.length) return fail(set, 409, "only an update that hasn't started can be canceled");
      await siteEvent(row, "update", { id: done[0]!.id, version: done[0]!.version, state: "canceled" }, s.userId);
      await pushSiteConfig(row.id);
      return { ok: true };
    })
    .post(
      `${base}/:id/commands`,
      async ({ request, set, params, body }) => {
        const s = await guard(request, set, params as Record<string, string>);
        if ("error" in s) return s;
        const row = await load(s, params.id);
        if (!row) return fail(set, 404, "not found");
        if (!row.publicKey) return fail(set, 409, "the site isn't enrolled yet");
        if (row.kind === "peer" && body.command !== "status" && body.command !== "resync") return fail(set, 400, "a peer platform only answers status and resync");
        const [c] = await db
          .insert(commands)
          .values({ organizationId: row.organizationId, siteId: row.id, command: body.command, args: body.args ?? {}, createdBy: s.userId, expiresAt: new Date(Date.now() + (body.ttlHours ?? 24) * 3600_000) })
          .returning();
        if (row.agentState === "online") await deliverCommands(row.id);
        const [after] = await db.select().from(commands).where(eq(commands.id, c!.id));
        return { command: after };
      },
      {
        body: t.Object({
          command: oneOf(SITE_COMMANDS),
          args: t.Optional(t.Record(t.String(), t.Union([t.String({ maxLength: 200 }), t.Number(), t.Boolean()]))),
          ttlHours: t.Optional(t.Number({ minimum: 1, maximum: 168 })),
        }),
      },
    )
    // Step 3: the org's devices and apps, and which of them this site holds.
    .get(`${base}/:id/assignments`, async ({ request, set, params }) => {
      const s = await guard(request, set, params as Record<string, string>);
      if ("error" in s) return s;
      const row = await load(s, params.id);
      if (!row) return fail(set, 404, "not found");
      const devs = await db
        .select({ id: devices.id, model: devices.device_model, serial: devices.serial_number, devEui: devices.dev_eui, mac: devices.mac_address, gatewayId: devices.gateway_id, siteId: siteDevices.siteId })
        .from(devices)
        .leftJoin(siteDevices, eq(siteDevices.deviceId, devices.id))
        .where(eq(devices.organization_id, row.organizationId));
      const siteNames = new Map((await db.select({ id: sites.id, name: sites.name }).from(sites).where(eq(sites.organizationId, row.organizationId))).map((x) => [x.id, x.name]));
      return {
        devices: devs
          .map((d) => ({ id: d.id, label: `${d.model.toUpperCase()} · ${d.serial ?? d.devEui ?? d.gatewayId ?? d.mac ?? d.id.slice(0, 8)}`, here: d.siteId === row.id, elsewhere: d.siteId && d.siteId !== row.id ? (siteNames.get(d.siteId) ?? "?") : null }))
          .sort((a, b) => a.label.localeCompare(b.label)),
        apps: (await db.select({ slug: orgApps.appSlug }).from(orgApps).where(eq(orgApps.organizationId, row.organizationId))).map((r) => r.slug).sort(),
      };
    })
    .put(
      `${base}/:id/devices`,
      async ({ request, set, params, body }) => {
        const s = await guard(request, set, params as Record<string, string>);
        if ("error" in s) return s;
        const row = await load(s, params.id);
        if (!row) return fail(set, 404, "not found");
        if (row.kind === "peer") return fail(set, 400, "a peer platform keeps its own devices: choose what it shares instead");
        const ids = [...new Set(body.deviceIds)];
        if (ids.length) {
          const mine = await db.select({ id: devices.id }).from(devices).where(and(inArray(devices.id, ids), eq(devices.organization_id, row.organizationId)));
          if (mine.length !== ids.length) return fail(set, 400, "some devices aren't the organization's");
        }
        await db.transaction(async (tx) => {
          await tx.delete(siteDevices).where(eq(siteDevices.siteId, row.id));
          // a device lives at one site: assigning it here moves it from another site
          if (ids.length) {
            await tx.delete(siteDevices).where(inArray(siteDevices.deviceId, ids));
            await tx.insert(siteDevices).values(ids.map((deviceId) => ({ deviceId, siteId: row.id, organizationId: row.organizationId })));
          }
        });
        await siteEvent(row, "config", { devices: ids.length }, s.userId);
        await pushSiteConfig(row.id);
        return { ok: true, devices: ids.length };
      },
      { body: t.Object({ deviceIds: t.Array(t.String({ format: "uuid" }), { maxItems: 5000 }) }) },
    )
    .delete(`${base}/:id`, async ({ request, set, params }) => {
      const s = await guard(request, set, params as Record<string, string>);
      if ("error" in s) return s;
      const row = await load(s, params.id);
      if (!row) return fail(set, 404, "not found");
      await db.delete(sites).where(eq(sites.id, row.id));
      return { ok: true };
    });
}

export const sitesRoutes = new Elysia()
  // The zc-agent's one call without a key yet. It proves it holds the private key by signing the code.
  .post(
    "/api/sites/enroll",
    async ({ set, body }) => {
      const code = normCode(body.code);
      if (!/^ZSE[A-Z0-9]{16}$/.test(code)) return fail(set, 400, "that isn't an enrollment code");
      if (!verifyNkeySignature(body.publicKey, code, body.sig)) return fail(set, 400, "the key's signature of the code doesn't check");
      const [row] = await db.select().from(sites).where(eq(sites.enrollCodeHash, sha256(code)));
      if (!row || !row.enrollExpiresAt || row.enrollExpiresAt.getTime() < Date.now()) return fail(set, 403, "unknown or expired code");
      if (!row.enabled) return fail(set, 403, "the site is disabled");
      const [taken] = await db.select({ id: sites.id }).from(sites).where(eq(sites.publicKey, body.publicKey));
      if (taken && taken.id !== row.id) return fail(set, 409, "that key belongs to another site");
      // single use: clear the code in the same statement that stores the key
      const done = await db
        .update(sites)
        .set({ publicKey: body.publicKey, enrolledAt: new Date(), enrollCodeHash: null, enrollExpiresAt: null, agentVersion: body.version ?? null, updatedAt: new Date() })
        .where(and(eq(sites.id, row.id), eq(sites.enrollCodeHash, sha256(code))))
        .returning({ id: sites.id });
      if (!done.length) return fail(set, 403, "unknown or expired code");
      await siteEvent(row, "enrolled", { version: body.version ?? null, platform: body.platform ?? null, key: `${body.publicKey.slice(0, 8)}…` });
      const [o] = await db.select({ slug: organization.slug }).from(organization).where(eq(organization.id, row.organizationId));
      return {
        site: { id: hex(row.id), name: row.name, org: o?.slug ?? null, orgId: hex(row.organizationId) },
        nats: siteNatsBoot(),
        protocol: { min: SITE_PROTOCOL_MIN, max: SITE_PROTOCOL },
      };
    },
    {
      body: t.Object({
        code: t.String({ maxLength: 40 }),
        publicKey: t.String({ pattern: "^U[A-Z2-7]{55}$" }),
        sig: t.String({ maxLength: 200 }),
        version: t.Optional(t.String({ maxLength: 40 })),
        platform: t.Optional(t.String({ maxLength: 40 })),
      }),
      detail: { summary: "A site's zc-agent enrolls with its one-time code and public NKey (D84)", tags: ["sites"] },
    },
  )
  // On every start: how to reach NATS now (the address or the sentinel may have changed since enrollment).
  // The agent signs "boot:{unix seconds}" with its key; accepted within 5 minutes.
  .post(
    "/api/sites/boot",
    async ({ set, body }) => {
      const msg = `boot:${body.ts}`;
      if (Math.abs(Date.now() / 1000 - body.ts) > 300) return fail(set, 400, "the site's clock is more than 5 minutes off");
      if (!verifyNkeySignature(body.publicKey, msg, body.sig)) return fail(set, 403, "bad signature");
      const [row] = await db.select().from(sites).where(eq(sites.publicKey, body.publicKey));
      if (!row || !row.enabled) return fail(set, 403, "unknown or disabled site");
      return { site: { id: hex(row.id), name: row.name, orgId: hex(row.organizationId) }, nats: siteNatsBoot(), protocol: { min: SITE_PROTOCOL_MIN, max: SITE_PROTOCOL } };
    },
    { body: t.Object({ publicKey: t.String({ pattern: "^U[A-Z2-7]{55}$" }), ts: t.Integer(), sig: t.String({ maxLength: 200 }) }) },
  )
  // D96: a catch-up file -- what the site's relay could no longer send (a gap older than the site's DATA stream),
  // exported from the site's InfluxDB as Parquet. Body = the file; the agent signs
  // "backfill:{ts}:{from}:{to}:{sha256 of the body}" with its key (headers). Kept until services/output/lake imports
  // it under the site's org (readings already in the lake are skipped). The same file twice is one row.
  .put(
    "/api/sites/backfill",
    async ({ request, query, set }) => {
      const key = request.headers.get("x-zc8-site-key") ?? "";
      const ts = Number(request.headers.get("x-zc8-ts"));
      const sig = request.headers.get("x-zc8-sig") ?? "";
      if (!/^U[A-Z2-7]{55}$/.test(key) || !Number.isInteger(ts)) return fail(set, 400, "missing site signature headers");
      if (Math.abs(Date.now() / 1000 - ts) > 300) return fail(set, 400, "the site's clock is more than 5 minutes off");
      const from = new Date(query.from), to = new Date(query.to);
      if (!(from.getTime() < to.getTime()) || to.getTime() - from.getTime() > 31 * 86_400_000) return fail(set, 400, "from/to: a range of at most 31 days");
      if (Number(request.headers.get("content-length") ?? 0) > BACKFILL_MAX_BYTES) return fail(set, 413, "file too large (64 MiB at most: send shorter ranges)");
      const data = Buffer.from(await request.arrayBuffer());
      if (data.length > BACKFILL_MAX_BYTES) return fail(set, 413, "file too large (64 MiB at most: send shorter ranges)");
      if (data.length < 4 || data.subarray(0, 4).toString("latin1") !== "PAR1") return fail(set, 400, "not a Parquet file");
      const sha = createHash("sha256").update(data).digest("hex");
      if (!verifyNkeySignature(key, `backfill:${ts}:${query.from}:${query.to}:${sha}`, sig)) return fail(set, 403, "bad signature");
      const [site] = await db.select().from(sites).where(eq(sites.publicKey, key));
      if (!site || !site.enabled) return fail(set, 403, "unknown or disabled site");
      const [row] = await db
        .insert(backfillFiles)
        .values({ siteId: site.id, organizationId: site.organizationId, rangeFrom: from, rangeTo: to, sha256: sha, size: data.length, data })
        .onConflictDoNothing()
        .returning({ id: backfillFiles.id });
      if (row) await siteEvent(site, "backfill", { from: query.from, to: query.to, bytes: data.length });
      return { id: row?.id ?? null, duplicate: !row, sha256: sha };
    },
    { query: t.Object({ from: t.String({ format: "date-time" }), to: t.String({ format: "date-time" }) }), parse: "none", detail: { summary: "A site uploads a catch-up file for its lake (D96)", tags: ["sites"] } },
  )
  // Releases (platform admins): upload a signed envelope from tools/zc-release; withdraw one.
  .get("/api/platform/sites/releases", async ({ request, set }) => {
    const ctx = await requirePlatformAdmin(request, set);
    if ("error" in ctx) return ctx;
    const rows = (await db.select().from(releases)).sort((a, b) => compareVersions(b.version, a.version));
    return { releases: rows.map((r) => ({ id: r.id, version: r.version, channel: r.channel, withdrawn: r.withdrawn, keyId: r.keyId, body: r.body, createdAt: r.createdAt })), keys: releaseKeys().length };
  })
  .post(
    "/api/platform/sites/releases",
    async ({ request, set, body }) => {
      const ctx = await requirePlatformAdmin(request, set);
      if ("error" in ctx) return ctx;
      const opened = openEnvelope(body);
      if ("error" in opened) return fail(set, 400, opened.error);
      const [dup] = await db.select({ id: releases.id }).from(releases).where(eq(releases.version, opened.body.version));
      if (dup) return fail(set, 409, `release ${opened.body.version} already exists`);
      const [row] = await db
        .insert(releases)
        .values({ version: opened.body.version, channel: opened.body.channel, manifest: body.manifest, sig: body.sig, keyId: body.key, body: opened.body, createdBy: ctx.session.user.id })
        .returning({ id: releases.id, version: releases.version });
      return row;
    },
    { body: t.Object({ manifest: t.String({ maxLength: 1_000_000 }), sig: t.String({ maxLength: 200 }), key: t.String({ maxLength: 100 }) }) },
  )
  .post("/api/platform/sites/releases/:id/withdraw", async ({ request, set, params }) => {
    const ctx = await requirePlatformAdmin(request, set);
    if ("error" in ctx) return ctx;
    if (!UUID.test(params.id)) return fail(set, 404, "not found");
    const done = await db.update(releases).set({ withdrawn: true }).where(eq(releases.id, params.id)).returning({ id: releases.id });
    return done.length ? { ok: true } : fail(set, 404, "not found");
  })
  .use(
    sitesRoutesFor("/api/orgs/:org/sites", async (request, set, params) => {
      const ctx = await requireOrgAdmin(request, set, params.org!);
      if ("error" in ctx) return { error: ctx.error as string };
      if (!ctx.isPlatformAdmin && !(await getOrgLimits(ctx.org.id)).sites) return fail(set, 403, "managing your own sites needs the Enterprise plan") as { error: string };
      return { orgId: ctx.org.id, userId: ctx.userId, platform: false };
    }),
  )
  .use(
    sitesRoutesFor("/api/platform/sites", async (request, set) => {
      const ctx = await requirePlatformAdmin(request, set);
      if ("error" in ctx) return { error: ctx.error as string };
      return { orgId: null, userId: ctx.session.user.id, platform: true };
    }),
  );
