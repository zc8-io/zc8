// Sites over NATS (DECISIONS.md D84; apps/docs engineering/sites.md). A site's zc-agent signs in with its NKey
// (services/nats-auth RoleSite) and:
//   publishes  site.{id}.hb          every 30 s: release version, protocol, capabilities, components, host,
//                                    data backlog, SRE summary, backups, the update it is applying
//   publishes  site.{id}.evt         update progress ({ type: "update", id, state, step, ok, detail })
//   publishes  siteapi.{id}.config   on (re)connect: "send me my desired state"
//   receives   site.{id}.cfg         the desired state (a publish, also pushed on every change)
//   answers    scmd.{id}             queued commands: status | resync | restart | logs | backup
//   publishes  data.{org}.>          the store-and-forward relay of the site's own DATA stream (JetStream)
// {id} = the site id as 32 hex. One replica handles each message (queue group "api", D48).
//
// Updates (approve-first in the maintenance window by default): the leader job here decides when an approved
// update is *released* to its site -- inside the site's window (or `now`), after the release's canaries --
// and only then puts it in the site's desired state; the agent verifies the signature itself and applies.
import { and, asc, desc, eq, inArray, isNotNull, lt, sql } from "drizzle-orm";
import { ownerDb as db } from "../db/client";
import { commands, events, releases, sites, updates, type Site, type SiteStatus, type UpdateState } from "../db/sites/schema";
import { organization } from "../db/auth/schema";
import { natsAvailable, natsConnection } from "../lib/nats";
import { registerJob } from "../jobs/leader";
import { compareVersions, SITE_PROTOCOL, SITE_PROTOCOL_MIN } from "./releases";
import { inWindow } from "./window";
import { siteConfig } from "./config";

export const hex = (uuid: string) => uuid.replaceAll("-", "");
const uuid = (h: string) => `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
const HEX32 = /^[0-9a-f]{32}$/;
const enc = new TextEncoder();
const dec = new TextDecoder();

export const SITE_OFFLINE_AFTER_S = 90; // 3 missed heartbeats
const OPEN: UpdateState[] = ["approved", "waiting", "applying"];

// ---- desired state ------------------------------------------------------------------------------------

async function releasedUpdate(siteId: string) {
  // an update the job released (step "sent") or one the agent is applying
  const [u] = await db
    .select()
    .from(updates)
    .where(and(eq(updates.siteId, siteId), inArray(updates.state, OPEN), sql`(${updates.state} = 'applying' or ${updates.step} = 'sent')`))
    .orderBy(desc(updates.approvedAt))
    .limit(1);
  if (!u) return null;
  const [r] = await db.select().from(releases).where(eq(releases.version, u.version));
  if (!r || r.withdrawn) return null;
  return { id: u.id, version: u.version, now: u.now, envelope: { manifest: r.manifest, sig: r.sig, key: r.keyId } };
}

// What the agent relays from its own DATA stream (subjects there): a site everything; a peer what it shares.
export function relayFilters(s: Pick<Site, "kind" | "share">): string[] {
  if (s.kind !== "peer" || s.share.scope === "all") return ["data.>"];
  if (s.share.scope === "public") return ["data.*.*.p.>"];
  return (s.share.devices ?? []).filter((d) => HEX32.test(d)).map((d) => `data.*.*.*.${d}`);
}

export async function desiredState(s: Site) {
  const [org] = await db.select({ slug: organization.slug }).from(organization).where(eq(organization.id, s.organizationId));
  const protocol = s.status?.protocol ?? SITE_PROTOCOL;
  return {
    schema: 1,
    site: { id: hex(s.id), name: s.name, org: org?.slug ?? null, orgId: hex(s.organizationId) },
    enabled: s.enabled,
    protocol: { min: SITE_PROTOCOL_MIN, max: SITE_PROTOCOL },
    updateNeeded: protocol < SITE_PROTOCOL_MIN,
    window: s.window,
    kind: s.kind,
    relay: { filters: relayFilters(s) },
    // a peer is another platform: it takes no updates or configuration from here (step 6)
    update: s.enabled && s.kind === "site" ? await releasedUpdate(s.id) : null,
    // step 3: the org, apps and devices the site's own zc8 holds (applied by the agent when `version` changes)
    config: s.enabled && s.kind === "site" ? await siteConfig(s) : null,
  };
}

export async function pushSiteConfig(siteId: string) {
  if (!natsAvailable()) return;
  try {
    const [s] = await db.select().from(sites).where(eq(sites.id, siteId));
    if (!s?.publicKey) return;
    (await natsConnection()).publish(`site.${hex(s.id)}.cfg`, enc.encode(JSON.stringify(await desiredState(s))));
  } catch (err) {
    console.warn("[sites] push config failed:", (err as Error).message);
  }
}

// ---- events -------------------------------------------------------------------------------------------

export async function siteEvent(s: Pick<Site, "id" | "organizationId">, kind: (typeof events.$inferInsert)["kind"], detail?: Record<string, unknown>, actor?: string | null) {
  await db.insert(events).values({ organizationId: s.organizationId, siteId: s.id, kind, detail, actor: actor ?? null });
}

// ---- heartbeats ---------------------------------------------------------------------------------------

const str = (v: unknown, n: number) => (typeof v === "string" ? v.slice(0, n) : undefined);
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

export function cleanStatus(b: Record<string, unknown>): SiteStatus {
  const host = (b.host ?? {}) as Record<string, unknown>;
  const backlog = (b.backlog ?? {}) as Record<string, unknown>;
  const sre = (b.sre ?? {}) as Record<string, unknown>;
  const backups = (b.backups ?? {}) as Record<string, unknown>;
  const update = b.update as Record<string, unknown> | null | undefined;
  return {
    protocol: num(b.protocol),
    capabilities: Array.isArray(b.capabilities) ? b.capabilities.filter((c) => typeof c === "string").slice(0, 50).map((c) => (c as string).slice(0, 40)) : undefined,
    platform: str(b.platform, 40),
    uptimeS: num(b.uptimeS),
    components: Array.isArray(b.components)
      ? b.components.slice(0, 60).map((c: Record<string, unknown>) => ({ name: str(c?.name, 60) ?? "?", service: str(c?.service, 63), image: str(c?.image, 200), version: str(c?.version, 40), state: str(c?.state, 20), health: str(c?.health, 20) }))
      : undefined,
    host: { cpuPct: num(host.cpuPct), memPct: num(host.memPct), diskPct: num(host.diskPct), diskFreeGB: num(host.diskFreeGB), load1: num(host.load1) },
    backlog: { pending: num(backlog.pending), oldestS: num(backlog.oldestS) ?? null, relayed: num(backlog.relayed), error: str(backlog.error, 300) ?? null },
    sre: { ok: num(sre.ok), warn: num(sre.warn), fail: num(sre.fail), failing: Array.isArray(sre.failing) ? sre.failing.slice(0, 20).map((f) => String(f).slice(0, 80)) : undefined },
    backups: { lastAt: str(backups.lastAt, 40) ?? null, ok: backups.ok === true },
    update: update ? { id: str(update.id, 40), state: str(update.state, 20), step: str(update.step, 60), error: str(update.error, 300) ?? null } : null,
    updateNeeded: num(b.protocol) !== undefined && num(b.protocol)! < SITE_PROTOCOL_MIN,
  };
}

async function noteHeartbeat(siteId: string, beat: Record<string, unknown>) {
  const version = str(beat.version, 40) ?? null;
  const status = cleanStatus(beat);
  const rows = (await db.execute(sql`
    with prev as (select id, organization_id, agent_state, agent_version, enabled from sites.sites where id = ${siteId} for update)
    update sites.sites s
       set agent_state = 'online', last_seen_at = now(), agent_version = ${version}, status = ${JSON.stringify(status)}::jsonb
      from prev where s.id = prev.id and prev.enabled
    returning prev.organization_id as org, prev.agent_state as state, prev.agent_version as version`)) as unknown as { org: string; state: string | null; version: string | null }[];
  const prev = rows[0];
  if (!prev) return;
  const s = { id: siteId, organizationId: prev.org };
  if (prev.state !== "online") await siteEvent(s, "online", { version });
  if (prev.version && version && prev.version !== version) await siteEvent(s, "version", { from: prev.version, to: version });
  // The replica that hears the site (it has NATS) sends what waits for it: queued commands, an update the
  // window/canaries now allow. Doesn't depend on the job leader having NATS.
  await deliverCommands(siteId);
  await releaseUpdates(siteId);
}

// ---- update progress from the agent --------------------------------------------------------------------

// The agent applied (or failed to apply) a configuration version on the site's own zc8 (step 3).
async function noteConfigEvent(siteId: string, e: Record<string, unknown>) {
  const version = str(e.version, 40);
  if (!version) return;
  const applied = {
    version,
    at: new Date().toISOString(),
    ok: e.ok === true,
    applied: num(e.applied),
    disabled: num(e.disabled),
    skipped: Array.isArray(e.skipped) ? e.skipped.slice(0, 50).map((x) => String(x).slice(0, 120)) : undefined,
    error: str(e.error, 1000) ?? null,
  };
  const [s] = await db.update(sites).set({ configApplied: applied }).where(eq(sites.id, siteId)).returning({ id: sites.id, organizationId: sites.organizationId });
  if (s) await siteEvent(s, "config", { applied: version, ok: applied.ok, devices: applied.applied ?? null, error: applied.error });
}

async function noteUpdateEvent(siteId: string, e: Record<string, unknown>) {
  if (e.type === "config") return noteConfigEvent(siteId, e);
  if (e.type !== "update" || typeof e.id !== "string") return;
  const state = str(e.state, 20) as UpdateState | undefined;
  const [u] = await db.select().from(updates).where(and(eq(updates.id, e.id), eq(updates.siteId, siteId)));
  if (!u || !state || !(["applying", "done", "failed", "rolled_back"] as UpdateState[]).includes(state)) return;
  if (!OPEN.includes(u.state)) return; // already finished or canceled
  const entry = { at: new Date().toISOString(), step: str(e.step, 60) ?? state, ok: e.ok !== false, detail: str(e.detail, 2000) };
  const finished = state !== "applying";
  await db
    .update(updates)
    .set({
      state,
      step: entry.step,
      error: finished && state !== "done" ? (str(e.detail, 2000) ?? state) : null,
      startedAt: u.startedAt ?? new Date(),
      finishedAt: finished ? new Date() : null,
      log: sql`${updates.log} || ${JSON.stringify([entry])}::jsonb`,
    })
    .where(eq(updates.id, u.id));
  if (finished) {
    await siteEvent({ id: siteId, organizationId: u.organizationId }, "update", { id: u.id, version: u.version, state, error: state === "done" ? null : entry.detail ?? null });
    await pushSiteConfig(siteId); // drop the finished update from its desired state
  }
}

// ---- commands -----------------------------------------------------------------------------------------

// Send every queued command of one site, oldest first. No responders = still offline: stays queued.
export async function deliverCommands(siteId: string) {
  if (!natsAvailable()) return;
  const queued = await db
    .select()
    .from(commands)
    .where(and(eq(commands.siteId, siteId), eq(commands.state, "queued")))
    .orderBy(asc(commands.createdAt))
    .limit(20);
  if (!queued.length) return;
  const nc = await natsConnection();
  for (const c of queued) {
    if (c.expiresAt.getTime() < Date.now()) {
      await db.update(commands).set({ state: "expired", doneAt: new Date() }).where(eq(commands.id, c.id));
      continue;
    }
    // claim it (another replica may be delivering too)
    const claimed = await db.update(commands).set({ state: "sent", attempts: sql`${commands.attempts} + 1` }).where(and(eq(commands.id, c.id), eq(commands.state, "queued"))).returning({ id: commands.id });
    if (!claimed.length) continue;
    try {
      const reply = await nc.request(`scmd.${hex(siteId)}`, enc.encode(JSON.stringify({ id: c.id, command: c.command, args: c.args, issued_at: c.createdAt.toISOString() })), { timeout: 60_000 });
      const r = JSON.parse(dec.decode(reply.data)) as { ok?: boolean; error?: string; data?: unknown };
      const result = { ok: r.ok === true, error: typeof r.error === "string" ? r.error.slice(0, 1000) : undefined, data: truncate(r.data) };
      await db.update(commands).set({ state: result.ok ? "done" : "failed", result, doneAt: new Date() }).where(eq(commands.id, c.id));
      await siteEvent({ id: siteId, organizationId: c.organizationId }, "command", { id: c.id, command: c.command, ok: result.ok, error: result.error ?? null }, c.createdBy);
    } catch (err) {
      const msg = (err as Error).message;
      // offline or timed out: back in the queue for the next heartbeat (until it expires)
      await db.update(commands).set({ state: "queued", result: { ok: false, error: /no responders|503/i.test(msg) ? "the site is offline" : msg } }).where(eq(commands.id, c.id));
      break;
    }
  }
}

// Command results are stored in Postgres: keep them small (a logs command's text is capped at 64 KB).
function truncate(v: unknown): unknown {
  const s = JSON.stringify(v ?? null);
  if (s.length <= 65_536) return v ?? null;
  return { truncated: true, text: s.slice(0, 65_536) };
}

// ---- jobs ---------------------------------------------------------------------------------------------

let listeningSince: number | null = null;

export async function markSitesOffline() {
  // right after this replica (re)connected nobody's beat has arrived yet: don't call every site offline
  if (listeningSince !== null && Date.now() - listeningSince < 2 * SITE_OFFLINE_AFTER_S * 1000) return;
  const gone = (await db.execute(sql`
    update sites.sites set agent_state = 'offline'
     where agent_state = 'online' and (last_seen_at is null or last_seen_at < now() - make_interval(secs => ${SITE_OFFLINE_AFTER_S}))
    returning id, organization_id, last_seen_at`)) as unknown as { id: string; organization_id: string; last_seen_at: string | Date | null }[];
  for (const g of gone) await siteEvent({ id: g.id, organizationId: g.organization_id }, "offline", { lastSeen: g.last_seen_at ? new Date(g.last_seen_at).toISOString() : null });
}

// Auto-update (opt-in per site): the newest release on the site's channel (or its pinned version) is
// approved automatically -- it still waits for the window and the canaries like any other.
export async function autoApprove() {
  const auto = await db.select().from(sites).where(and(eq(sites.autoUpdate, true), eq(sites.enabled, true), eq(sites.kind, "site"), isNotNull(sites.publicKey)));
  if (!auto.length) return;
  const rels = (await db.select().from(releases).where(eq(releases.withdrawn, false))).sort((a, b) => compareVersions(b.version, a.version));
  for (const s of auto) {
    const target = s.pinnedVersion ? rels.find((r) => r.version === s.pinnedVersion) : rels.find((r) => r.channel === "stable" || s.channel === "beta");
    if (!target || (s.agentVersion && compareVersions(target.version, s.agentVersion) <= 0)) continue;
    const [open] = await db.select({ id: updates.id, version: updates.version }).from(updates).where(and(eq(updates.siteId, s.id), inArray(updates.state, OPEN)));
    if (open?.version === target.version) continue;
    const [done] = await db.select({ id: updates.id }).from(updates).where(and(eq(updates.siteId, s.id), eq(updates.version, target.version), inArray(updates.state, ["failed", "rolled_back"])));
    if (done) continue; // a failed auto-update isn't retried by itself: an admin approves it again
    await approveUpdate(s, target.version, { auto: true });
  }
}

export async function approveUpdate(s: Site, version: string, o: { now?: boolean; auto?: boolean; actor?: string | null } = {}) {
  // one open update per site: a newer approval replaces one that hasn't started
  await db
    .update(updates)
    .set({ state: "canceled", finishedAt: new Date(), step: "replaced" })
    .where(and(eq(updates.siteId, s.id), inArray(updates.state, ["approved", "waiting"])));
  const [u] = await db
    .insert(updates)
    .values({ organizationId: s.organizationId, siteId: s.id, version, fromVersion: s.agentVersion, now: o.now ?? false, auto: o.auto ?? false, approvedBy: o.actor ?? null })
    .returning();
  await siteEvent(s, "update", { id: u!.id, version, state: "approved", auto: o.auto ?? false, now: o.now ?? false }, o.actor);
  await releaseUpdates(s.id);
  return u!;
}

// Release approved updates to their sites: inside the window (or `now`), after the canaries, while online.
export async function releaseUpdates(siteId?: string) {
  const open = await db
    .select({ u: updates, s: sites })
    .from(updates)
    .innerJoin(sites, eq(sites.id, updates.siteId))
    .where(and(inArray(updates.state, ["approved", "waiting"]), siteId ? eq(updates.siteId, siteId) : undefined));
  for (const { u, s } of open) {
    let wait: string | null = null;
    const [rel] = await db.select({ withdrawn: releases.withdrawn }).from(releases).where(eq(releases.version, u.version));
    if (!rel || rel.withdrawn) {
      await db.update(updates).set({ state: "canceled", step: "withdrawn", finishedAt: new Date() }).where(eq(updates.id, u.id));
      continue;
    }
    if (!s.canary) {
      const canary = await db
        .select({ state: updates.state })
        .from(updates)
        .innerJoin(sites, eq(sites.id, updates.siteId))
        .where(and(eq(updates.version, u.version), eq(sites.canary, true)));
      if (canary.some((c) => c.state === "failed" || c.state === "rolled_back")) wait = "canaries failed";
      else if (canary.some((c) => OPEN.includes(c.state))) wait = "canaries";
    }
    if (!wait && !s.enabled) wait = "disabled";
    if (!wait && !u.now && !inWindow(s.window)) wait = "window";
    if (!wait && s.agentState !== "online") wait = "offline";
    if (wait) {
      if (u.state !== "waiting" || u.step !== wait) await db.update(updates).set({ state: "waiting", step: wait }).where(eq(updates.id, u.id));
      continue;
    }
    if (u.step === "sent" || !natsAvailable()) continue; // only a replica that can push it releases it
    // claim it: the job and a heartbeat on another replica may both get here
    const claimed = await db.update(updates).set({ state: "approved", step: "sent" }).where(and(eq(updates.id, u.id), sql`${updates.step} is distinct from 'sent'`)).returning({ id: updates.id });
    if (claimed.length) await pushSiteConfig(s.id);
  }
}

registerJob({ name: "sites-offline", everyMs: 15_000, run: markSitesOffline });
registerJob({ name: "sites-updates", everyMs: 30_000, run: async () => (await autoApprove(), await releaseUpdates()) });
registerJob({
  name: "sites-commands",
  everyMs: 20_000,
  run: async () => {
    await db.update(commands).set({ state: "expired", doneAt: new Date() }).where(and(eq(commands.state, "queued"), lt(commands.expiresAt, new Date())));
    const online = await db.selectDistinct({ id: commands.siteId }).from(commands).innerJoin(sites, eq(sites.id, commands.siteId)).where(and(eq(commands.state, "queued"), eq(sites.agentState, "online")));
    for (const s of online) await deliverCommands(s.id);
  },
});

// ---- the bridge ---------------------------------------------------------------------------------------

async function siteFor(subject: string) {
  const id = subject.split(".")[1];
  if (!id || !HEX32.test(id)) return null;
  const [s] = await db.select().from(sites).where(and(eq(sites.id, uuid(id)), isNotNull(sites.publicKey)));
  return s ?? null;
}

let started = false;
export async function startSitesBridge() {
  if (started || !natsAvailable()) return;
  started = true;
  let nc;
  try {
    nc = await natsConnection();
  } catch (err) {
    started = false;
    return console.warn("[sites] NATS unavailable:", (err as Error).message);
  }
  const lastWrite = new Map<string, number>();
  void (async () => {
    const sub = nc.subscribe("site.*.hb", { queue: "api" });
    listeningSince = Date.now();
    void sub.closed.then(() => (listeningSince = null));
    void (async () => {
      for await (const st of nc.status()) {
        if (st.type === "disconnect") listeningSince = null;
        else if (st.type === "reconnect") listeningSince = Date.now();
      }
    })();
    for await (const m of sub) {
      const id = m.subject.split(".")[1] ?? "";
      if (!HEX32.test(id) || Date.now() - (lastWrite.get(id) ?? 0) < 10_000) continue;
      lastWrite.set(id, Date.now());
      try {
        await noteHeartbeat(uuid(id), JSON.parse(dec.decode(m.data)));
      } catch (e) {
        console.warn("[sites] heartbeat:", (e as Error).message);
      }
    }
  })();
  void (async () => {
    for await (const m of nc.subscribe("site.*.evt", { queue: "api" })) {
      try {
        const id = m.subject.split(".")[1] ?? "";
        if (HEX32.test(id)) await noteUpdateEvent(uuid(id), JSON.parse(dec.decode(m.data)));
      } catch (e) {
        console.warn("[sites] event:", (e as Error).message);
      }
    }
  })();
  void (async () => {
    for await (const m of nc.subscribe("siteapi.*.config", { queue: "api" })) {
      const s = await siteFor(m.subject).catch(() => null);
      if (s) await pushSiteConfig(s.id);
    }
  })();
  console.log("[sites] site agent bridge on NATS (site.*.hb, site.*.evt, siteapi.*.config)");
}
