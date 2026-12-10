// WebLab API (DECISIONS.md D36) -- one org app since D43. Every rig is the org's, usually run by a
// team (rigs.team_id; null = the org's):
//   org owners/admins, the rig team's leads,
//   teams granted "manager" over it         manage it and its control queue (grant, reorder, revoke, extend)
//   the rig team's members                  watch it and queue for control
//   every org member (students)             the same, on rigs whose audience is "org"
//   anyone with a rig's public link         watches (no names, no control)
// ?team= narrows the list to that team's grant.
//
//   GET    /api/orgs/:org/weblab?team=                   rigs I can see
//   POST   /api/orgs/:org/weblab/rigs                    { name, kind, ... }          (manage)
//   PATCH  /api/orgs/:org/weblab/rigs/:id                { name?, audience?, ... }    (manage)
//   DELETE /api/orgs/:org/weblab/rigs/:id                                              (manage)
//   GET    /api/orgs/:org/weblab/rigs/:id                state: parameters, session, queue, log, history
//   GET    /api/orgs/:org/weblab/rigs/:id/stream         SSE: frames + state signals
//   POST   /api/orgs/:org/weblab/rigs/:id/control        { action: request | leave }
//   POST   /api/orgs/:org/weblab/rigs/:id/queue          { action: revoke | grant | remove | extend, sessionId?, minutes? } (manage)
//   PUT    /api/orgs/:org/weblab/rigs/:id/queue          { ids }  queue order                 (manage)
//   POST   /api/orgs/:org/weblab/rigs/:id/commands       { epoch, change }  (the controller)
//   POST   /api/orgs/:org/weblab/rigs/:id/share          new public link (token shown once)  (manage)
//   DELETE /api/orgs/:org/weblab/rigs/:id/share          stop public viewing                 (manage)
//   GET    /api/orgs/:org/weblab/cameras                 the org's cameras a rig can show  (manage)
//   GET    /api/orgs/:org/weblab/devices?kind=           the org's ESP32s of that kind's model  (manage)
//   GET    /api/orgs/:org/weblab/rigs/:id/camera/play    WebRTC/HLS play info for the rig's RTSP camera (D32)
//   GET    /api/public/weblab/:token                                 public state (no names)
//   GET    /api/public/weblab/:token/stream                          public SSE
//   GET    /api/public/weblab/:token/camera/play                     the same play info, for the public link
import { Elysia, t } from "elysia";
import { createHash, randomBytes } from "node:crypto";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { db, ownerDb } from "../db/client";
import { user } from "../db/auth/schema";
import { projects } from "../db/projects/schema";
import { devices } from "../db/schema";
import { RIG_KINDS, type Rig, type RigKind, commands, rigs, sessions } from "../db/weblab/schema";
import { invalidateContext, isDenied, resolveAccess } from "../access/guard";
import { appView, isDeniedView, itemRights, mayOwn, ownerChoices, ownerFor, seesRestricted, type AppView } from "../access/app-view";
import { KINDS } from "../weblab/kinds";
import { ensureRig, history, reloadRig, rigEpoch, scheduleExpiry, sseResponse, startWeblab, watcherCount } from "../weblab/hub";
import { ControlError, advance, expireOverdue, extend, grant, leave, removeFromQueue, reorderQueue, requestControl, revoke, sendCommand } from "../weblab/control";
import { registerJob } from "../jobs/leader";
import { streams } from "../db/tv/schema";
import { tvConfigured, playInfo } from "../tv/agents";

type Set = { status?: number | string };
const fail = (set: Set, status: number, error: string) => {
  set.status = status;
  return { error };
};
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

// ------------------------------------------------------------------ boot
void startWeblab((rigId) => void advance(rigId).catch((err) => console.error("[weblab] expiry failed:", err)))
  .then(async () => {
    const active = await ownerDb.select({ rigId: sessions.rigId, expiresAt: sessions.expiresAt }).from(sessions).where(eq(sessions.status, "active"));
    for (const a of active) scheduleExpiry(a.rigId, a.expiresAt);
  })
  .catch((err) => console.error("[weblab] start failed:", err));
registerJob({ name: "weblab-expiry", everyMs: 15_000, run: expireOverdue });

// ------------------------------------------------------------------ access
async function access(request: Request, set: Set, orgSlug: string, teamSlug?: string) {
  const a = await resolveAccess(request, ["weblab"], { orgParam: "org" }, { org: orgSlug });
  if (isDenied(a)) return fail(set, a.status, a.error);
  const v = await appView(a, "weblab", teamSlug);
  if (isDeniedView(v)) return fail(set, v.status, v.error);
  return { ...v, userId: v.userId! };
}
type Ctx = AppView & { userId: string };
const canSee = (c: Ctx, r: Rig) => c.allowsItem(r) && (r.audience === "org" || seesRestricted(c, r));
const MANAGE = "only org owners/admins, the rig team's leads and teams that manage it can change it";
// May set rigs up at all (the camera/device pickers): creates rigs, or manages one.
const managesAny = async (c: Ctx) => {
  const ch = ownerChoices(c);
  if (ch.org || ch.teams.size) return true;
  return (await db.select().from(rigs).where(eq(rigs.organizationId, c.orgId))).some((r) => itemRights(c, r).manage);
};

async function rigFor(c: Ctx, set: Set, id: string) {
  const [rig] = await db.select().from(rigs).where(and(eq(rigs.id, id), eq(rigs.organizationId, c.orgId)));
  if (!rig || !canSee(c, rig)) return fail(set, 404, "not found");
  ensureRig(rig);
  return Object.assign(rig, { manage: itemRights(c, rig).manage });
}

const controlError = (set: Set, err: unknown) => {
  if (err instanceof ControlError) return fail(set, err.status, err.message);
  throw err;
};

async function names(ids: (string | null | undefined)[]) {
  const list = [...new Set(ids.filter((x): x is string => !!x))];
  if (!list.length) return new Map<string, string>();
  const rows = await ownerDb.select({ id: user.id, name: user.name }).from(user).where(inArray(user.id, list));
  return new Map(rows.map((r) => [r.id, r.name]));
}

// Everything the rig page shows. `viewer` null = public link: no names, no ids of people.
// The rig's camera as the page plays it: a linked Cameras-app camera (RTSP -> WebRTC through
// /camera/play; other kinds by URL) or the rig's own direct URL.
async function rigCamera(rig: Rig) {
  if (rig.cameraId) {
    const [c] = await ownerDb.select().from(streams).where(and(eq(streams.id, rig.cameraId), eq(streams.organizationId, rig.organizationId), eq(streams.enabled, true)));
    if (!c) return null;
    return c.kind === "rtsp"
      ? { kind: "rtsp" as const, url: null, cameraId: c.id, name: c.name, streaming: await tvConfigured(rig.organizationId) }
      : { kind: c.kind, url: c.url, cameraId: c.id, name: c.name, streaming: true };
  }
  return rig.cameraKind && rig.cameraUrl ? { kind: rig.cameraKind, url: rig.cameraUrl, cameraId: null, name: null, streaming: true } : null;
}

async function cameraPlay(rig: Rig, set: Set) {
  const cam = await rigCamera(rig);
  if (!cam || cam.kind !== "rtsp" || !cam.cameraId) return fail(set, 404, "this rig has no RTSP camera");
  const info = await playInfo(cam.cameraId);
  if (!info) return fail(set, 503, "no video gateway carries this camera");
  return info;
}

async function rigState(rig: Rig, viewer: { userId: string; manage: boolean } | null) {
  const open = await ownerDb
    .select()
    .from(sessions)
    .where(and(eq(sessions.rigId, rig.id), inArray(sessions.status, ["queued", "active"])))
    .orderBy(asc(sessions.position), asc(sessions.requestedAt));
  const log = await ownerDb.select().from(commands).where(eq(commands.rigId, rig.id)).orderBy(desc(commands.createdAt)).limit(30);
  const active = open.find((s) => s.status === "active") ?? null;
  const queue = open.filter((s) => s.status === "queued");
  const who = viewer ? await names([...open.map((s) => s.userId), active?.grantedBy, ...log.map((l) => l.userId)]) : new Map<string, string>();
  const mine = viewer ? open.find((s) => s.userId === viewer.userId) : undefined;
  return {
    rig: {
      id: rig.id,
      name: rig.name,
      description: rig.description,
      kind: rig.kind,
      audience: rig.audience,
      driver: rig.driver,
      enabled: rig.enabled,
      sessionMinutes: rig.sessionMinutes,
      camera: await rigCamera(rig),
      public: !!rig.publicTokenSha256,
      deviceId: viewer?.manage ? rig.deviceId : undefined,
    },
    spec: KINDS[rig.kind],
    params: { ...KINDS[rig.kind].defaults, ...rig.params },
    epoch: rig.epoch,
    // Device rigs: the epoch the ESP32 reports running (it ignores commands of older epochs).
    rigEpoch: rig.driver === "device" ? rigEpoch(rig.id) : null,
    serverTime: Date.now(),
    watchers: watcherCount(rig.id),
    active: active
      ? {
          sessionId: viewer ? active.id : undefined,
          userId: viewer ? active.userId : undefined,
          name: viewer ? (who.get(active.userId) ?? "?") : undefined,
          startedAt: active.startedAt,
          expiresAt: active.expiresAt,
          grantedBy: viewer && active.grantedBy ? (who.get(active.grantedBy) ?? null) : null,
        }
      : null,
    queue: viewer ? queue.map((s, i) => ({ sessionId: s.id, userId: s.userId, name: who.get(s.userId) ?? "?", place: i + 1, requestedAt: s.requestedAt })) : [],
    queueLength: queue.length,
    me: viewer
      ? {
          status: mine?.status ?? null,
          place: mine?.status === "queued" ? queue.findIndex((s) => s.id === mine.id) + 1 : null,
          epoch: mine?.status === "active" ? mine.epoch : null,
          canManage: viewer.manage,
        }
      : null,
    log: log.map((l) => ({
      id: l.id,
      at: l.createdAt,
      change: l.change,
      status: l.status,
      error: l.error,
      latencyMs: l.latencyMs,
      by: l.userId ? (viewer ? (who.get(l.userId) ?? "?") : "controller") : "platform",
    })),
  };
}

const params = t.Object({ org: t.String() });
const rigParams = t.Object({ org: t.String(), id: t.String({ format: "uuid" }) });
const teamQ = t.Object({ team: t.Optional(t.String({ maxLength: 80 })) });
const rigBody = {
  name: t.String({ minLength: 1, maxLength: 80 }),
  description: t.Optional(t.Nullable(t.String({ maxLength: 500 }))),
  audience: t.Optional(t.Union([t.Literal("team"), t.Literal("org")])),
  driver: t.Optional(t.Union([t.Literal("sim"), t.Literal("device")])),
  deviceId: t.Optional(t.Nullable(t.String({ format: "uuid" }))),
  sessionMinutes: t.Optional(t.Integer({ minimum: 1, maximum: 240 })),
  cameraId: t.Optional(t.Nullable(t.String({ format: "uuid" }))),
  cameraKind: t.Optional(t.Nullable(t.Union([t.Literal("hls"), t.Literal("mjpeg"), t.Literal("snapshot"), t.Literal("embed")]))),
  cameraUrl: t.Optional(t.Nullable(t.String({ maxLength: 1000 }))),
  enabled: t.Optional(t.Boolean()),
};

async function checkCamera(c: Ctx, cameraId: string | null | undefined) {
  if (!cameraId) return true;
  const [x] = await db.select({ id: streams.id }).from(streams).where(and(eq(streams.id, cameraId), eq(streams.organizationId, c.orgId)));
  return !!x;
}

async function checkDevice(c: Ctx, deviceId: string | null | undefined, kind?: RigKind) {
  if (!deviceId) return true;
  const [d] = await db.select({ id: devices.id, model: devices.device_model }).from(devices).where(and(eq(devices.id, deviceId), eq(devices.organization_id, c.orgId)));
  return !!d && (!kind || d.model === KINDS[kind].deviceModel);
}

export const weblabRoutes = new Elysia()
  .get(
    "/api/orgs/:org/weblab",
    async ({ request, set, params, query }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const all = await db.select().from(rigs).where(eq(rigs.organizationId, c.orgId)).orderBy(asc(rigs.sort), asc(rigs.createdAt));
      const mine = all.filter((r) => canSee(c, r));
      const open = mine.length
        ? await ownerDb.select().from(sessions).where(and(inArray(sessions.rigId, mine.map((r) => r.id)), inArray(sessions.status, ["queued", "active"])))
        : [];
      const who = await names(open.filter((s) => s.status === "active").map((s) => s.userId));
      const choices = ownerChoices(c);
      const slugs = new Map((await db.select({ id: projects.id, slug: projects.slug }).from(projects).where(eq(projects.organizationId, c.orgId))).map((p) => [p.id, p.slug]));
      return {
        team: c.team,
        canManage: choices.org || choices.teams.size > 0 || mine.some((r) => itemRights(c, r).manage),
        canCreate: choices.org || choices.teams.size > 0,
        owners: { org: choices.org, teams: [...choices.teams].map((id) => ({ id, slug: slugs.get(id) ?? id })) },
        isMember: true,
        kinds: RIG_KINDS,
        rigs: mine.map((r) => {
          const act = open.find((s) => s.rigId === r.id && s.status === "active");
          return {
            id: r.id,
            name: r.name,
            kind: r.kind,
            audience: r.audience,
            driver: r.driver,
            enabled: r.enabled,
            public: !!r.publicTokenSha256,
            team: r.teamId ? (slugs.get(r.teamId) ?? null) : null,
            canManage: itemRights(c, r).manage,
            controller: act ? { name: who.get(act.userId) ?? "?", me: act.userId === c.userId } : null,
            queueLength: open.filter((s) => s.rigId === r.id && s.status === "queued").length,
            watchers: watcherCount(r.id),
          };
        }),
      };
    },
    { params, query: teamQ, detail: { summary: "WebLab rigs I can see", tags: ["weblab"] } },
  )
  .get(
    "/api/orgs/:org/weblab/cameras",
    async ({ request, set, params, query }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      if (!(await managesAny(c))) return fail(set, 403, MANAGE);
      const rows = await db.select({ id: streams.id, name: streams.name, kind: streams.kind, teamId: streams.teamId, location: streams.location }).from(streams).where(eq(streams.organizationId, c.orgId)).orderBy(asc(streams.name));
      return { streaming: await tvConfigured(c.orgId), cameras: rows };
    },
    { params, query: teamQ, detail: { summary: "Cameras a rig can show", tags: ["weblab"] } },
  )
  .get(
    "/api/orgs/:org/weblab/devices",
    async ({ request, set, params, query }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      if (!(await managesAny(c))) return fail(set, 403, MANAGE);
      const model = KINDS[query.kind].deviceModel;
      const rows = await db
        .select({ id: devices.id, serial: devices.serial_number, mac: devices.mac_address, team_id: devices.team_id, visibility: devices.visibility })
        .from(devices)
        .where(and(eq(devices.organization_id, c.orgId), eq(devices.device_model, model)));
      return { model, devices: rows.filter((d) => c.sees(d)).map((d) => ({ id: d.id, label: `${model.toUpperCase()} · ${d.serial ?? d.mac ?? d.id.slice(0, 8)}` })) };
    },
    { params, query: t.Object({ kind: t.Union([t.Literal("tank"), t.Literal("stepper"), t.Literal("thermal")]), team: t.Optional(t.String({ maxLength: 80 })) }), detail: { summary: "ESP32s a rig of this kind can use", tags: ["weblab"] } },
  )
  .get(
    "/api/orgs/:org/weblab/rigs/:id/camera/play",
    async ({ request, set, params, query }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const rig = await rigFor(c, set, params.id);
      if ("error" in rig) return rig;
      return cameraPlay(rig, set);
    },
    { params: rigParams, query: teamQ, detail: { summary: "Play the rig's RTSP camera", tags: ["weblab"] } },
  )
  .get(
    "/api/public/weblab/:token/camera/play",
    async ({ set, params }) => {
      const rig = await publicRig(params.token);
      if (!rig) return fail(set, 404, "not found");
      return cameraPlay(rig, set);
    },
    { params: t.Object({ token: t.String({ pattern: "^[0-9a-f]{48}$" }) }), detail: { summary: "Play a public rig's RTSP camera", tags: ["weblab"] } },
  )
  .post(
    "/api/orgs/:org/weblab/rigs",
    async ({ request, set, params, query, body }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const teamId = ownerFor(c, body.teamId);
      if (!mayOwn(c, teamId)) return fail(set, 403, MANAGE);
      if (!(await checkDevice(c, body.deviceId, body.kind))) return fail(set, 400, `the device must be a ${KINDS[body.kind].deviceModel} of this organization`);
      if (body.driver === "device" && !body.deviceId) return fail(set, 400, "an ESP32 rig needs its device");
      if (!(await checkCamera(c, body.cameraId))) return fail(set, 400, "unknown camera");
      const [row] = await db
        .insert(rigs)
        .values({ ...body, organizationId: c.orgId, teamId, params: { ...KINDS[body.kind].defaults } })
        .returning();
      await reloadRig(row!.id);
      if (row!.audience === "org") invalidateContext();
      return { id: row!.id };
    },
    { params, query: teamQ, body: t.Object({ ...rigBody, teamId: t.Optional(t.Nullable(t.String({ format: "uuid" }))), kind: t.Union([t.Literal("tank"), t.Literal("stepper"), t.Literal("thermal")]) }), detail: { summary: "Create a rig", tags: ["weblab"] } },
  )
  .patch(
    "/api/orgs/:org/weblab/rigs/:id",
    async ({ request, set, params, query, body }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const rig = await rigFor(c, set, params.id);
      if ("error" in rig) return rig;
      if (!rig.manage) return fail(set, 403, MANAGE);
      if (!(await checkDevice(c, body.deviceId, rig.kind))) return fail(set, 400, `the device must be a ${KINDS[rig.kind].deviceModel} of this organization`);
      if ((body.driver ?? rig.driver) === "device" && !(body.deviceId !== undefined ? body.deviceId : rig.deviceId)) return fail(set, 400, "an ESP32 rig needs its device");
      if (!(await checkCamera(c, body.cameraId))) return fail(set, 400, "unknown camera");
      await db.update(rigs).set(body).where(eq(rigs.id, rig.id));
      await reloadRig(rig.id);
      if (body.audience && body.audience !== rig.audience) invalidateContext();
      await advance(rig.id); // switched on again -> the queue may move; off -> watchers see it
      return { ok: true };
    },
    { params: rigParams, query: teamQ, body: t.Partial(t.Object(rigBody)), detail: { summary: "Edit a rig", tags: ["weblab"] } },
  )
  .delete(
    "/api/orgs/:org/weblab/rigs/:id",
    async ({ request, set, params, query }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const rig = await rigFor(c, set, params.id);
      if ("error" in rig) return rig;
      if (!rig.manage) return fail(set, 403, MANAGE);
      await db.delete(rigs).where(eq(rigs.id, rig.id));
      await reloadRig(rig.id);
      invalidateContext();
      return { ok: true };
    },
    { params: rigParams, query: teamQ, detail: { summary: "Delete a rig", tags: ["weblab"] } },
  )
  .get(
    "/api/orgs/:org/weblab/rigs/:id",
    async ({ request, set, params, query }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const rig = await rigFor(c, set, params.id);
      if ("error" in rig) return rig;
      const state = await rigState(rig, { userId: c.userId, manage: rig.manage });
      return query.history === "0" ? state : { ...state, history: history(rig.id) };
    },
    { params: rigParams, query: t.Object({ history: t.Optional(t.String()), team: t.Optional(t.String({ maxLength: 80 })) }), detail: { summary: "A rig's live state", tags: ["weblab"] } },
  )
  .get(
    "/api/orgs/:org/weblab/rigs/:id/stream",
    async ({ request, set, params, query }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const rig = await rigFor(c, set, params.id);
      if ("error" in rig) return rig;
      return sseResponse(rig.id, request);
    },
    { params: rigParams, query: teamQ, detail: { summary: "A rig's live stream (SSE)", tags: ["weblab"] } },
  )
  .post(
    "/api/orgs/:org/weblab/rigs/:id/control",
    async ({ request, set, params, query, body }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const rig = await rigFor(c, set, params.id);
      if ("error" in rig) return rig;
      try {
        if (body.action === "request") await requestControl(rig.id, c.orgId, c.userId);
        else await leave(rig.id, c.userId);
        return { ok: true };
      } catch (err) {
        return controlError(set, err);
      }
    },
    { params: rigParams, query: teamQ, body: t.Object({ action: t.Union([t.Literal("request"), t.Literal("leave")]) }), detail: { summary: "Queue for control / leave", tags: ["weblab"] } },
  )
  .post(
    "/api/orgs/:org/weblab/rigs/:id/queue",
    async ({ request, set, params, query, body }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const rig = await rigFor(c, set, params.id);
      if ("error" in rig) return rig;
      if (!rig.manage) return fail(set, 403, MANAGE);
      try {
        if (body.action === "revoke") await revoke(rig.id, c.userId);
        else if (body.action === "extend") await extend(rig.id, body.minutes ?? rig.sessionMinutes);
        else if (!body.sessionId) return fail(set, 400, "sessionId is required");
        else if (body.action === "grant") await grant(rig.id, body.sessionId, c.userId);
        else await removeFromQueue(rig.id, body.sessionId, c.userId);
        return { ok: true };
      } catch (err) {
        return controlError(set, err);
      }
    },
    {
      params: rigParams,
      query: teamQ,
      body: t.Object({
        action: t.Union([t.Literal("revoke"), t.Literal("grant"), t.Literal("remove"), t.Literal("extend")]),
        sessionId: t.Optional(t.String({ format: "uuid" })),
        minutes: t.Optional(t.Integer({ minimum: 1, maximum: 240 })),
      }),
      detail: { summary: "Run the control queue", tags: ["weblab"] },
    },
  )
  .put(
    "/api/orgs/:org/weblab/rigs/:id/queue",
    async ({ request, set, params, query, body }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const rig = await rigFor(c, set, params.id);
      if ("error" in rig) return rig;
      if (!rig.manage) return fail(set, 403, MANAGE);
      await reorderQueue(rig.id, body.ids);
      return { ok: true };
    },
    { params: rigParams, query: teamQ, body: t.Object({ ids: t.Array(t.String({ format: "uuid" }), { maxItems: 500 }) }), detail: { summary: "Reorder the control queue", tags: ["weblab"] } },
  )
  .post(
    "/api/orgs/:org/weblab/rigs/:id/commands",
    async ({ request, set, params, query, body }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const rig = await rigFor(c, set, params.id);
      if ("error" in rig) return rig;
      try {
        return await sendCommand(rig.id, c.userId, body.epoch, body.change);
      } catch (err) {
        return controlError(set, err);
      }
    },
    { params: rigParams, query: teamQ, body: t.Object({ epoch: t.Integer(), change: t.Record(t.String(), t.Any()) }), detail: { summary: "Change a rig's parameters (the controller)", tags: ["weblab"] } },
  )
  .post(
    "/api/orgs/:org/weblab/rigs/:id/share",
    async ({ request, set, params, query }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const rig = await rigFor(c, set, params.id);
      if ("error" in rig) return rig;
      if (!rig.manage) return fail(set, 403, MANAGE);
      const token = randomBytes(24).toString("hex");
      await db.update(rigs).set({ publicTokenSha256: sha256(token) }).where(eq(rigs.id, rig.id));
      return { token };
    },
    { params: rigParams, query: teamQ, detail: { summary: "New public watch link (replaces the old one)", tags: ["weblab"] } },
  )
  .delete(
    "/api/orgs/:org/weblab/rigs/:id/share",
    async ({ request, set, params, query }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const rig = await rigFor(c, set, params.id);
      if ("error" in rig) return rig;
      if (!rig.manage) return fail(set, 403, MANAGE);
      await db.update(rigs).set({ publicTokenSha256: null }).where(eq(rigs.id, rig.id));
      return { ok: true };
    },
    { params: rigParams, query: teamQ, detail: { summary: "Stop public viewing", tags: ["weblab"] } },
  )
  // Public link: the token is the only credential (owner pool, looked up by its hash -- no org yet).
  .get(
    "/api/public/weblab/:token",
    async ({ set, params }) => {
      const rig = await publicRig(params.token);
      if (!rig) return fail(set, 404, "not found");
      return { ...(await rigState(rig, null)), history: history(rig.id) };
    },
    { params: t.Object({ token: t.String({ pattern: "^[0-9a-f]{48}$" }) }), detail: { summary: "A public rig's state", tags: ["weblab"] } },
  )
  .get(
    "/api/public/weblab/:token/stream",
    async ({ request, set, params }) => {
      const rig = await publicRig(params.token);
      if (!rig) return fail(set, 404, "not found");
      return sseResponse(rig.id, request);
    },
    { params: t.Object({ token: t.String({ pattern: "^[0-9a-f]{48}$" }) }), detail: { summary: "A public rig's live stream (SSE)", tags: ["weblab"] } },
  );

async function publicRig(token: string) {
  const [rig] = await ownerDb.select().from(rigs).where(eq(rigs.publicTokenSha256, sha256(token)));
  if (!rig?.enabled) return null;
  ensureRig(rig);
  return rig;
}
