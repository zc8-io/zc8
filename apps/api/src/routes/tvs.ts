// Cameras app API (DECISIONS.md D27) -- one org app since D43. A camera is the org's, usually run by a
// team (cameras.team_id; null = the org's). Like a device it is every app user's (visibility "org")
// unless restricted to its team ("team": that team's members and org owners/admins); ?team= narrows
// to that team's grant. Its team's leads and manager grants manage it (itemRights). Created in a
// team's view, a camera is that team's and restricted to it unless asked otherwise. device_id links
// the registry device that carries its data (people count, ...).
//   GET    /api/orgs/:org/tvs?team=
//   GET    /api/orgs/:org/tvs/readings?team=  latest values of the linked devices, per camera
//   POST   /api/orgs/:org/tvs                 { ..., teamId?, visibility?, deviceId? }
//   PATCH  /api/orgs/:org/tvs/:id
//   DELETE /api/orgs/:org/tvs/:id
//   GET    /api/orgs/:org/tvs/:id/play        RTSP cameras: WebRTC/HLS URLs + play token (D32)
//   GET    /api/orgs/:org/tvs/:id/shares      share links (managers; D66)
//   POST   /api/orgs/:org/tvs/:id/shares      { label?, hours? } -> token, shown once
//   DELETE /api/orgs/:org/tvs/:id/shares/:shareId   revoke
//   GET    /api/public/camera-shares/:token       PUBLIC: camera name + org, while the link is valid
//   GET    /api/public/camera-shares/:token/play  PUBLIC: WebRTC/HLS URLs + a short play token
import { Elysia, t } from "elysia";
import { and, asc, desc, eq, inArray, isNull, or } from "drizzle-orm";
import { db, ownerDb } from "../db/client";
import { projects } from "../db/projects/schema";
import { STREAM_KINDS, streamShares, streams } from "../db/tv/schema";
import { organization } from "../db/auth/schema";
import { bindTenant } from "../db/client";
import { createHash, randomBytes } from "node:crypto";
import { isDenied, resolveAccess } from "../access/guard";
import { appView, isDeniedView, itemRights, mayOwn, ownerChoices, ownerFor, seesRestricted, type AppView } from "../access/app-view";
import { devices, sensors } from "../db/schema";
import { latestValues } from "../energy/overview";
import { encryptSecret } from "../lib/secrets";
import { tvAgents } from "../db/tv/agents";
import { ONLINE_MS, playInfo, shareBaseUrl, syncSoon, srtLinks, withoutCredentials } from "../tv/agents";
import { webUrl } from "../lib/public-url";

type Set = { status?: number | string };

export async function access(request: Request, set: Set, orgSlug: string, teamSlug?: string) {
  const a = await resolveAccess(request, ["tvs"], { orgParam: "org" }, { org: orgSlug });
  if (isDenied(a)) {
    set.status = a.status;
    return { error: a.error } as const;
  }
  const v = await appView(a, "tvs", teamSlug);
  if (isDeniedView(v)) {
    set.status = v.status;
    return { error: v.error } as const;
  }
  return v;
}
const shown = (c: AppView, cam: { id: string; teamId: string | null; visibility: string }) => c.allowsItem(cam) && (cam.visibility !== "team" || seesRestricted(c, cam));

// visibility/team/device of a new or edited camera: restricting needs a team; a linked device must
// be one the caller sees.
async function checkCamera(c: AppView, teamId: string | null, visibility: string | undefined, deviceId: string | null | undefined) {
  if (visibility === "team" && !teamId) return "a camera restricted to a team needs a team";
  if (deviceId) {
    const [d] = await db.select({ id: devices.id, team_id: devices.team_id, visibility: devices.visibility }).from(devices).where(and(eq(devices.id, deviceId), eq(devices.organization_id, c.orgId)));
    if (!d || !c.sees(d)) return "unknown device";
  }
  return null;
}
async function cameraOf(c: AppView, id: string) {
  const [row] = await db.select().from(streams).where(and(eq(streams.id, id), eq(streams.organizationId, c.orgId)));
  return row && shown(c, row) ? { ...row, ...itemRights(c, row) } : undefined;
}
const MANAGE = "only org owners/admins, the camera team's leads and teams that manage it can change it";

const body = t.Object({
  name: t.String({ minLength: 1, maxLength: 80 }),
  location: t.Optional(t.Union([t.String({ maxLength: 120 }), t.Null()])),
  assetId: t.Optional(t.Union([t.String({ format: "uuid" }), t.Null()])),
  kind: t.Union(STREAM_KINDS.map((k) => t.Literal(k))),
  // http(s) for browser-playable kinds; rtsp(s) for "rtsp" (checked against the kind below); none for "srt"
  // (the sender pushes -- its publish link comes from GET /tvs/:id/srt, D78).
  url: t.Optional(t.String({ minLength: 8, maxLength: 2000, pattern: "^(https?|rtsps?)://" })),
  snapshotIntervalSec: t.Optional(t.Integer({ minimum: 1, maximum: 3600 })),
  enabled: t.Optional(t.Boolean()),
  lat: t.Optional(t.Union([t.Number({ minimum: -90, maximum: 90 }), t.Null()])),
  lng: t.Optional(t.Union([t.Number({ minimum: -180, maximum: 180 }), t.Null()])),
  sort: t.Optional(t.Integer({ minimum: 0, maximum: 10000 })),
  // RTSP: pin to one video gateway (null = automatic).
  agentId: t.Optional(t.Union([t.String({ format: "uuid" }), t.Null()])),
  // The team that runs it (null = the org); default: the open team view's team.
  teamId: t.Optional(t.Union([t.String({ format: "uuid" }), t.Null()])),
  // "team" = only that team (and org owners/admins) see it; default: "team" when created in a team's view.
  visibility: t.Optional(t.Union([t.Literal("org"), t.Literal("team")])),
  deviceId: t.Optional(t.Union([t.String({ format: "uuid" }), t.Null()])),
});
const orgParams = t.Object({ org: t.String() });
const teamQ = t.Object({ team: t.Optional(t.String({ maxLength: 80 })) });

// Never send the encrypted RTSP source out.
type Row = typeof streams.$inferSelect;
export const publicStream = ({ sourceEnc: _s, ...c }: Row) => c;

// kind/url as stored: an RTSP URL is encrypted into source_enc and kept in `url` without credentials.
function storedSource(kind: string | undefined, url: string | undefined): { error: string } | Partial<Row> {
  if (kind === "srt") return { url: "", sourceEnc: null }; // pushed: no source to store (D78)
  if (kind && url === undefined) return { error: "this kind needs a URL" };
  if (!kind || url === undefined) return {};
  const rtsp = /^rtsps?:\/\//i.test(url);
  if (kind === "rtsp" && !rtsp) return { error: "an RTSP camera needs an rtsp:// URL" };
  if (kind !== "rtsp" && rtsp) return { error: "rtsp:// URLs need the RTSP kind (the browser can't play them directly)" };
  return kind === "rtsp" ? { url: withoutCredentials(url), sourceEnc: encryptSecret(url) } : { url, sourceEnc: null };
}
// TV agents this org's streams may use: its own and the shared ones (owner pool: shared rows
// have no org, RLS would hide them; filtered explicitly).
async function usableGateways(orgId: string) {
  const rows = await ownerDb
    .select({ id: tvAgents.id, name: tvAgents.name, site: tvAgents.site, organizationId: tvAgents.organizationId, lastSeenAt: tvAgents.lastSeenAt })
    .from(tvAgents)
    .where(and(eq(tvAgents.enabled, true), or(eq(tvAgents.organizationId, orgId), isNull(tvAgents.organizationId))))
    .orderBy(asc(tvAgents.name));
  const now = Date.now();
  return rows.map((g) => ({ id: g.id, name: g.name, site: g.site, shared: g.organizationId === null, online: !!g.lastSeenAt && now - g.lastSeenAt.getTime() < ONLINE_MS }));
}
export async function badAgent(orgId: string, id: string | null | undefined) {
  if (!id) return null;
  return (await usableGateways(orgId)).some((g) => g.id === id) ? null : "unknown video gateway";
}

const idParams = t.Object({ org: t.String(), id: t.String({ format: "uuid" }) });

// ------------------------------------------------------------------ share links (D66)
const shareHash = (token: string) => createHash("sha256").update(token).digest("hex");
const STREAMABLE = (kind: string) => kind === "rtsp" || kind === "drone" || kind === "srt";
// A valid link (not revoked, not expired, camera enabled): cross-org by nature (the token is the key),
// then bound to the camera's org like any request.
async function sharedCamera(token: string) {
  const [row] = await ownerDb
    .select({ share: streamShares, cam: streams, orgName: organization.name })
    .from(streamShares)
    .innerJoin(streams, eq(streams.id, streamShares.streamId))
    .innerJoin(organization, eq(organization.id, streamShares.organizationId))
    .where(eq(streamShares.tokenSha256, shareHash(token)));
  if (!row || row.share.revokedAt || (row.share.expiresAt && row.share.expiresAt < new Date()) || !row.cam.enabled || !STREAMABLE(row.cam.kind)) return null;
  await bindTenant(row.cam.organizationId);
  return row;
}
const publicShare = (r: typeof streamShares.$inferSelect) => ({ id: r.id, label: r.label, createdBy: r.createdBy, createdAt: r.createdAt, expiresAt: r.expiresAt, revokedAt: r.revokedAt, lastUsedAt: r.lastUsedAt });
const tokenP = t.Object({ token: t.String({ pattern: "^[0-9a-f]{48}$" }) });

export const tvRoutes = new Elysia()
  .get(
    "/api/orgs/:org/tvs",
    async ({ request, set, params, query }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const rows = (await db.select().from(streams).where(eq(streams.organizationId, c.orgId)).orderBy(asc(streams.sort), asc(streams.name))).filter((cam) => shown(c, cam));
      const choices = ownerChoices(c);
      const canCreate = choices.org || choices.teams.size > 0;
      const canManage = canCreate || rows.some((cam) => itemRights(c, cam).manage);
      const gws = await usableGateways(c.orgId);
      const slugs = new Map((await db.select({ id: projects.id, slug: projects.slug }).from(projects).where(eq(projects.organizationId, c.orgId))).map((p) => [p.id, p.slug]));
      // Devices a camera's data can come from (managers' picker): the ones the caller sees.
      const deviceOptions = canManage
        ? (await db.select({ id: devices.id, model: devices.device_model, serial: devices.serial_number, devEui: devices.dev_eui, mac: devices.mac_address, team_id: devices.team_id, visibility: devices.visibility }).from(devices).where(eq(devices.organization_id, c.orgId)))
            .filter((d) => c.sees(d))
            .map((d) => ({ id: d.id, label: `${d.model.toUpperCase()} · ${d.devEui ?? d.mac ?? d.serial ?? d.id.slice(0, 8)}` }))
        : [];
      return {
        devices: deviceOptions,
        team: c.team,
        canManage,
        canCreate,
        owners: { org: choices.org, teams: [...choices.teams].map((id) => ({ id, slug: slugs.get(id) ?? id })) },
        streaming: gws.length > 0,
        agents: canManage ? gws : [],
        cameras: rows.map((cam) => ({ ...publicStream(cam), team: cam.teamId ? (slugs.get(cam.teamId) ?? null) : null, canManage: itemRights(c, cam).manage })),
      };
    },
    { params: orgParams, query: teamQ, detail: { summary: "The cameras the caller may watch", tags: ["cameras"] } },
  )
  .post(
    "/api/orgs/:org/tvs",
    async ({ request, set, params, query, body: b }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const teamId = ownerFor(c, b.teamId);
      if (!mayOwn(c, teamId)) return ((set.status = 403), { error: MANAGE });
      // Created in a team's view for that team: restricted to it unless asked otherwise.
      const visibility = b.visibility ?? (teamId && c.team?.id === teamId ? "team" : "org");
      const bad = await checkCamera(c, teamId, visibility, b.deviceId);
      if (bad) return ((set.status = 400), { error: bad });
      const src = storedSource(b.kind, b.url);
      if ("error" in src) return ((set.status = 400), src);
      const badGw = await badAgent(c.orgId, b.agentId);
      if (badGw) return ((set.status = 400), { error: badGw });
      const [row] = await db.insert(streams).values({ ...b, ...src, url: src.url ?? b.url ?? "", organizationId: c.orgId, teamId, visibility }).returning();
      if (row!.kind === "rtsp") syncSoon();
      set.status = 201;
      return publicStream(row!);
    },
    { params: orgParams, query: teamQ, body, detail: { summary: "Add a camera", tags: ["cameras"] } },
  )
  .patch(
    "/api/orgs/:org/tvs/:id",
    async ({ request, set, params, query, body: b }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const cur = await cameraOf(c, params.id);
      if (!cur) return ((set.status = 404), { error: "camera not found" });
      if (!cur.manage || (b.teamId !== undefined && !mayOwn(c, b.teamId))) return ((set.status = 403), { error: MANAGE });
      const bad = await checkCamera(c, b.teamId !== undefined ? b.teamId : cur.teamId, b.visibility ?? cur.visibility, b.deviceId);
      if (bad) return ((set.status = 400), { error: bad });
      // An aircraft's camera (D54) keeps its kind and source: only name/place/team/visibility change here.
      if (cur.kind === "drone" && (b.kind !== undefined || b.url !== undefined || b.agentId !== undefined)) return ((set.status = 400), { error: "an aircraft's camera is managed in the Drones app" });
      // Switching kind needs the URL again (an RTSP source can't be read back to reuse).
      if (b.kind && b.kind !== cur.kind && b.url === undefined) return ((set.status = 400), { error: "changing the kind needs the URL too" });
      const src = storedSource(b.kind ?? cur.kind, b.url);
      if ("error" in src) return ((set.status = 400), src);
      const badGw = await badAgent(c.orgId, b.agentId);
      if (badGw) return ((set.status = 400), { error: badGw });
      const [row] = await db.update(streams).set({ ...b, ...src }).where(eq(streams.id, cur.id)).returning();
      if (row!.kind === "rtsp" || cur.kind === "rtsp") syncSoon();
      return publicStream(row!);
    },
    { params: idParams, query: teamQ, body: t.Partial(body), detail: { summary: "Update a camera", tags: ["cameras"] } },
  )
  .delete(
    "/api/orgs/:org/tvs/:id",
    async ({ request, set, params, query }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const cur = await cameraOf(c, params.id);
      if (!cur) return ((set.status = 404), { error: "camera not found" });
      if (!cur.manage) return ((set.status = 403), { error: MANAGE });
      await db.delete(streams).where(eq(streams.id, cur.id));
      if (cur.kind === "rtsp") syncSoon();
      return { ok: true };
    },
    { params: idParams, query: teamQ, detail: { summary: "Remove a camera", tags: ["cameras"] } },
  )
  // Live numbers over the video: each shown camera's linked device, its latest readings.
  .get(
    "/api/orgs/:org/tvs/readings",
    async ({ request, set, params, query }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const cams = (await db.select().from(streams).where(eq(streams.organizationId, c.orgId))).filter((cam) => cam.deviceId && shown(c, cam));
      const ids = [...new Set(cams.map((cam) => cam.deviceId!))];
      if (!ids.length) return {};
      const devRows = await db.select({ id: devices.id, team_id: devices.team_id, visibility: devices.visibility }).from(devices).where(and(eq(devices.organization_id, c.orgId), inArray(devices.id, ids)));
      const seen = new Set(devRows.filter((d) => c.sees(d)).map((d) => d.id));
      const types = [...new Set((await db.select({ type: sensors.sensor_type }).from(sensors).where(and(inArray(sensors.device_id, [...seen].length ? [...seen] : ids), eq(sensors.allow, true)))).map((r) => r.type))];
      const latest = types.length && seen.size ? await latestValues(c.orgSlug, [...seen], types, new Date()) : new Map();
      return Object.fromEntries(
        cams
          .filter((cam) => seen.has(cam.deviceId!))
          .map((cam) => [cam.id, [...(latest.get(cam.deviceId!) ?? new Map()).entries()].map(([type, x]) => ({ type, v: x.v, t: x.t })).sort((a, b) => a.type.localeCompare(b.type))]),
      );
    },
    { params: orgParams, query: teamQ, detail: { summary: "Latest readings of the cameras' linked devices", tags: ["cameras"] } },
  )
  .get(
    "/api/orgs/:org/tvs/:id/play",
    async ({ request, set, params, query }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const row = await cameraOf(c, params.id);
      if (!row?.enabled) return ((set.status = 404), { error: "camera not found" });
      if (!STREAMABLE(row.kind)) return ((set.status = 400), { error: "only RTSP, SRT and drone streams go through a ZCTV agent" });
      const info = await playInfo(row.id);
      if (!info) return ((set.status = 503), { error: "no video gateway carries this camera (add one in Administration > Agents > TV agents)" });
      return info;
    },
    { params: idParams, query: teamQ, detail: { summary: "Play an RTSP camera (WebRTC/HLS + token)", tags: ["cameras"] } },
  )
  // D78: SRT links -- the publish link for an SRT stream (an encoder's address, token valid a year) and a read
  // link for any stream on an agent with SRT (OBS/vMix pulling it; 4 h). Those who can manage the stream.
  .get(
    "/api/orgs/:org/tvs/:id/srt",
    async ({ request, set, params, query }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const row = await cameraOf(c, params.id);
      if (!row?.enabled || !STREAMABLE(row.kind)) return ((set.status = 404), { error: "stream not found" });
      if (!row.manage) return ((set.status = 403), { error: MANAGE });
      const links = await srtLinks(row.id);
      if (!links?.read) return ((set.status = 409), { error: "no ZCTV agent with an SRT address carries this stream (Administration > ZCTV agents: SRT URL)" });
      set.headers["cache-control"] = "no-store";
      return links;
    },
    { params: idParams, query: teamQ, detail: { summary: "SRT publish/read links of a stream (D78)", tags: ["cameras"] } },
  )
  .get(
    "/api/orgs/:org/tvs/:id/shares",
    async ({ request, set, params, query }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const row = await cameraOf(c, params.id);
      if (!row) return ((set.status = 404), { error: "camera not found" });
      if (!row.manage) return ((set.status = 403), { error: MANAGE });
      const rows = await db.select().from(streamShares).where(eq(streamShares.streamId, row.id)).orderBy(desc(streamShares.createdAt));
      return { shares: rows.map(publicShare) };
    },
    { params: idParams, query: teamQ, detail: { summary: "A camera's share links", tags: ["cameras"] } },
  )
  .post(
    "/api/orgs/:org/tvs/:id/shares",
    async ({ request, set, params, query, body }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const row = await cameraOf(c, params.id);
      if (!row) return ((set.status = 404), { error: "camera not found" });
      if (!row.manage) return ((set.status = 403), { error: MANAGE });
      if (!STREAMABLE(row.kind)) return ((set.status = 400), { error: "only RTSP and drone cameras stream through the gateway, so only they can be shared" });
      const token = randomBytes(24).toString("hex");
      const [s] = await db
        .insert(streamShares)
        .values({ organizationId: c.orgId, streamId: row.id, tokenSha256: shareHash(token), label: body.label?.trim() || null, createdBy: c.userId ?? null, expiresAt: body.hours ? new Date(Date.now() + body.hours * 3_600_000) : null })
        .returning();
      set.status = 201;
      return { ...publicShare(s!), token, url: `${await shareBaseUrl(row.id, webUrl())}/v/${token}` };
    },
    {
      params: idParams,
      query: teamQ,
      // hours: how long the link works (1 h .. 1 year); absent = until revoked.
      body: t.Object({ label: t.Optional(t.String({ maxLength: 80 })), hours: t.Optional(t.Integer({ minimum: 1, maximum: 8760 })) }),
      detail: { summary: "New share link (token shown once)", tags: ["cameras"] },
    },
  )
  .delete(
    "/api/orgs/:org/tvs/:id/shares/:shareId",
    async ({ request, set, params, query }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const row = await cameraOf(c, params.id);
      if (!row) return ((set.status = 404), { error: "camera not found" });
      if (!row.manage) return ((set.status = 403), { error: MANAGE });
      const gone = await db
        .update(streamShares)
        .set({ revokedAt: new Date() })
        .where(and(eq(streamShares.id, params.shareId), eq(streamShares.streamId, row.id), isNull(streamShares.revokedAt)))
        .returning({ id: streamShares.id });
      if (!gone.length) return ((set.status = 404), { error: "share link not found" });
      return { ok: true };
    },
    { params: t.Object({ org: t.String(), id: t.String({ format: "uuid" }), shareId: t.String({ format: "uuid" }) }), query: teamQ, detail: { summary: "Revoke a share link", tags: ["cameras"] } },
  )
  .get(
    "/api/public/camera-shares/:token",
    async ({ set, params }) => {
      const r = await sharedCamera(params.token);
      if (!r) return ((set.status = 404), { error: "this link doesn't work (expired, revoked or wrong)" });
      return { name: r.cam.name, location: r.cam.location, org: r.orgName, expiresAt: r.share.expiresAt };
    },
    { params: tokenP, detail: { summary: "A shared camera (public)", tags: ["cameras"] } },
  )
  .get(
    "/api/public/camera-shares/:token/play",
    async ({ set, params }) => {
      const r = await sharedCamera(params.token);
      if (!r) return ((set.status = 404), { error: "this link doesn't work (expired, revoked or wrong)" });
      const info = await playInfo(r.cam.id);
      if (!info) return ((set.status = 503), { error: "the camera's video gateway is offline" });
      await db.update(streamShares).set({ lastUsedAt: new Date() }).where(eq(streamShares.id, r.share.id));
      return info;
    },
    { params: tokenP, detail: { summary: "Play a shared camera (public, short play token)", tags: ["cameras"] } },
  );
