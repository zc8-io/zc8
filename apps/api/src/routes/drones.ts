// Drones app API (DECISIONS.md D54) -- one org app (D43): every aircraft is the org's, usually a
// team's (aircraft.team_id); per aircraft (itemRights) org owners/admins, the owning team's leads and
// teams granted "manager" manage it, operators record flights.
//
//   GET    /api/orgs/:org/drones?team=                      aircraft (live state), routes, learned model codes
//   POST   /api/orgs/:org/drones/aircraft                   { name, model?, aircraftSn?, rcSn?, teamId? }  (+ its registry device)
//   PATCH  /api/orgs/:org/drones/aircraft/:id               { name?, aircraftSn?, rcSn? }
//   DELETE /api/orgs/:org/drones/aircraft/:id               (its flights go with it; the registry device and its history stay)
//   POST   /api/orgs/:org/drones/aircraft/:id/pair          a 6-digit code for zc8's /dji page in DJI Pilot 2 (10 min)
//   GET    /api/orgs/:org/drones/aircraft/:id/play          its live video (WebRTC/HLS + token), like a camera
//   POST   /api/orgs/:org/drones/aircraft/:id/live          { action: start|stop, videoId?, quality? } (through the DJI bridge)
//   GET    /api/orgs/:org/drones/aircraft/:id/flights       flights, newest first (no track)
//   POST   /api/orgs/:org/drones/aircraft/:id/flights       plan a flight: { authorization, routeId?, notes? }
//   GET    /api/orgs/:org/drones/flights/:id                a flight with its track
//   PATCH  /api/orgs/:org/drones/flights/:id                { authorization?, notes? }
//   POST   /api/orgs/:org/drones/routes                     { name, heightM, speedMs, finish, waypoints, teamId? }
//   PATCH  /api/orgs/:org/drones/routes/:id                 same, optional
//   DELETE /api/orgs/:org/drones/routes/:id
//   GET    /api/orgs/:org/drones/routes/:id/kmz             DJI WPML KMZ for Pilot 2 (needs the model's codes)
//   POST   /api/orgs/:org/drones/models/:model/learn        KMZ body: learn the aircraft/payload codes from a route made on the controller
// Public (DJI Pilot 2's webview, no session):
//   POST   /api/dji/pair                                    { code } -> MQTT login + Cloud API license for Pilot 2
import { Elysia, t } from "elysia";
import { registerDevice } from "../devices/register";
import { and, asc, desc, eq } from "drizzle-orm";
import { db, ownerDb } from "../db/client";
import { projects } from "../db/projects/schema";
import { deviceModels, devices, sensors } from "../db/schema";
import { aircraft, flights, modelCodes, routes } from "../db/drones/schema";
import { isDenied, resolveAccess } from "../access/guard";
import { appView, isDeniedView, itemRights, mayOwn, ownerChoices, ownerFor, type AppView } from "../access/app-view";
import { checkLimit } from "../billing/limits";
import { kmz, learnCodes } from "../drones/wpml";
import { ensureCamera, sendLive, videoSources } from "../drones/live";
import { streams } from "../db/tv/schema";
import { playInfo, pushInfo, streamAddress, syncSoon } from "../tv/agents";
import { oneOf } from "../lib/one-of";
import { DJI_CONTROLLERS, aircraftLink, controllersFor, isAircraftModel } from "@zc8/types";
import { PUBLIC_URL, appUrl, webUrl } from "../lib/public-url";
import { setting } from "../settings/store";

type Status = { status?: number | string };
type Ctx = AppView;
const fail = (set: Status, status: number, error: string) => ((set.status = status), { error });

async function access(request: Request, set: Status, orgSlug: string, teamSlug?: string) {
  const a = await resolveAccess(request, ["drones"], { orgParam: "org" }, { org: orgSlug });
  if (isDenied(a)) {
    set.status = a.status;
    return { error: a.error } as const;
  }
  const v = await appView(a, "drones", teamSlug);
  if (isDeniedView(v)) {
    set.status = v.status;
    return { error: v.error } as const;
  }
  return v;
}

async function aircraftOf(c: Ctx, id: string) {
  const [a] = await db.select().from(aircraft).where(and(eq(aircraft.id, id), eq(aircraft.organizationId, c.orgId)));
  return a && c.allowsItem(a) ? { ...a, ...itemRights(c, a) } : undefined;
}

const SN = t.String({ pattern: "^[0-9A-Za-z]{6,32}$" });
const hex = (u: string) => u.replaceAll("-", "");
// The MQTT address DJI Pilot 2 connects to: tcp:// or ws:// only (Pilot 2's cloud module), NATS's
// MQTT listener. DJI_MQTT_URL in production (e.g. tcp://nats.example.edu.br:1883 on the campus Wi-Fi).
const pilotMqttUrl = () => setting("dji.mqttUrl") || `tcp://${new URL(PUBLIC_URL || "http://localhost").hostname}:1883`;
// Where DJI Pilot 2 reaches apps/api (its route library, src/routes/dji-pilot.ts): DJI_API_URL, else the
// public address.
const pilotApiUrl = () => (setting("dji.apiUrl") || PUBLIC_URL || appUrl()).replace(/\/$/, "");
const view = ({ mqttTokenSha256, pairCode, pairCodeExpiresAt, liveCapacity, liveCommand, ...a }: typeof aircraft.$inferSelect) => ({
  ...a,
  // cloud = DJI Pilot 2 (paired: telemetry, routes, video on command); rtmp = DJI Fly, video only (D65).
  link: aircraftLink(a.model),
  paired: !!mqttTokenSha256,
  videos: videoSources(liveCapacity, a.aircraftSn),
  liveCommand: liveCommand ? { method: liveCommand.method, videoId: liveCommand.videoId, at: liveCommand.at, result: liveCommand.result ?? null, error: liveCommand.error ?? null, answeredAt: liveCommand.answeredAt ?? null } : null,
});

const waypointT = t.Object({
  lat: t.Number({ minimum: -90, maximum: 90 }),
  lng: t.Number({ minimum: -180, maximum: 180 }),
  height: t.Optional(t.Number({ minimum: 2, maximum: 500 })),
  speed: t.Optional(t.Number({ minimum: 1, maximum: 15 })),
  actions: t.Optional(
    t.Array(t.Object({ type: oneOf(["photo", "video_start", "video_stop", "hover", "gimbal"] as const), seconds: t.Optional(t.Number({ minimum: 1, maximum: 600 })), pitch: t.Optional(t.Number({ minimum: -90, maximum: 30 })) }), {
      maxItems: 10,
    }),
  ),
});
const routeBody = t.Object({
  name: t.String({ minLength: 1, maxLength: 120 }),
  heightM: t.Number({ minimum: 2, maximum: 500 }),
  speedMs: t.Number({ minimum: 1, maximum: 15 }),
  finish: oneOf(["goHome", "autoLand", "noAction"] as const),
  waypoints: t.Array(waypointT, { maxItems: 500 }),
  teamId: t.Optional(t.Union([t.String({ format: "uuid" }), t.Null()])),
});
const authorizationT = t.Object({
  sarpas: t.Optional(t.String({ maxLength: 80 })),
  sarpasValidUntil: t.Optional(t.String({ maxLength: 40 })),
  flysafe: t.Optional(t.String({ maxLength: 200 })),
  notes: t.Optional(t.String({ maxLength: 2000 })),
  checklist: t.Optional(t.Record(t.String({ maxLength: 40 }), t.Boolean())),
});

const orgP = t.Object({ org: t.String() });
const idP = t.Object({ org: t.String(), id: t.String({ format: "uuid" }) });
const teamQ = t.Object({ team: t.Optional(t.String({ maxLength: 80 })) });

export const droneRoutes = new Elysia()
  .get(
    "/api/orgs/:org/drones",
    async ({ request, set, params, query }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const [list, rts, codes, open] = await Promise.all([
        db.select().from(aircraft).where(eq(aircraft.organizationId, c.orgId)).orderBy(asc(aircraft.name)),
        db.select().from(routes).where(eq(routes.organizationId, c.orgId)).orderBy(desc(routes.updatedAt)),
        db.select().from(modelCodes).where(eq(modelCodes.organizationId, c.orgId)),
        db.select({ id: flights.id, aircraftId: flights.aircraftId, startedAt: flights.startedAt }).from(flights).where(and(eq(flights.organizationId, c.orgId), eq(flights.status, "flying"))),
      ]);
      const slugs = new Map((await db.select({ id: projects.id, slug: projects.slug }).from(projects).where(eq(projects.organizationId, c.orgId))).map((p) => [p.id, p.slug]));
      const choices = ownerChoices(c);
      return {
        team: c.team,
        canCreate: choices.org || choices.teams.size > 0,
        owners: { org: choices.org, teams: [...choices.teams].map((id) => ({ id, slug: slugs.get(id) ?? id })) },
        aircraft: list
          .filter((a) => c.allowsItem(a))
          .map((a) => ({ ...view(a), team: a.teamId ? (slugs.get(a.teamId) ?? null) : null, ...itemRights(c, a), flight: open.find((f) => f.aircraftId === a.id) ?? null })),
        routes: rts.filter((r) => c.allowsItem(r)).map((r) => ({ ...r, ...itemRights(c, r) })),
        codes: codes.map(({ model, droneEnum, droneSubEnum, payloadEnum, payloadPosition, learnedAt }) => ({ model, droneEnum, droneSubEnum, payloadEnum, payloadPosition, learnedAt })),
      };
    },
    { params: orgP, query: teamQ, detail: { summary: "Aircraft, routes and learned model codes", tags: ["drones"] } },
  )
  .post(
    "/api/orgs/:org/drones/aircraft",
    async ({ request, set, params, query, body }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const teamId = ownerFor(c, body.teamId);
      if (!mayOwn(c, teamId)) return fail(set, 403, "you can't add aircraft for that team");
      const model = body.model ?? "matrice4_t";
      if (!isAircraftModel(model)) return fail(set, 400, `${model} isn't an aircraft model`);
      const [m] = await db.select().from(deviceModels).where(eq(deviceModels.code, model));
      if (!m) return fail(set, 400, `unknown aircraft model ${model}`);
      const controller = body.controller ?? controllersFor(model)[0]!;
      if (!controllersFor(model).includes(controller)) return fail(set, 400, `${model} isn't flown with ${controller} (use ${controllersFor(model).join(", ")})`);
      const limit = await checkLimit(c.orgId, "devices");
      if (limit) return fail(set, 403, limit);
      const row = await db.transaction(async (tx) => {
        // Its telemetry device: the parser decodes its OSD with the model's decoder (go-parse dji).
        // D88: the one way in (with the model's catalog sensors)
        const d = await registerDevice(tx, { orgId: c.orgId, model, via: "drones", createdBy: c.userId, serial: body.aircraftSn?.toUpperCase() ?? null, teamId, assetId: body.assetId ?? null, skipLimit: true });
        const [a] = await tx
          .insert(aircraft)
          .values({ organizationId: c.orgId, teamId, name: body.name, model, controller, aircraftSn: body.aircraftSn?.toUpperCase() ?? null, rcSn: body.rcSn?.toUpperCase() ?? null, registryDeviceId: d!.id })
          .returning();
        return a!;
      });
      await ensureCamera(row);
      set.status = 201;
      return view(row);
    },
    {
      params: orgP,
      query: teamQ,
      body: t.Object({
        name: t.String({ minLength: 1, maxLength: 80 }),
        model: t.Optional(t.String({ maxLength: 40 })),
        controller: t.Optional(oneOf(DJI_CONTROLLERS)),
        aircraftSn: t.Optional(SN),
        rcSn: t.Optional(SN),
        teamId: t.Optional(t.Union([t.String({ format: "uuid" }), t.Null()])),
        assetId: t.Optional(t.Union([t.String({ format: "uuid" }), t.Null()])),
      }),
      detail: { summary: "Add an aircraft (and its telemetry device)", tags: ["drones"] },
    },
  )
  .patch(
    "/api/orgs/:org/drones/aircraft/:id",
    async ({ request, set, params, query, body }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const a = await aircraftOf(c, params.id);
      if (!a) return fail(set, 404, "aircraft not found");
      if (!a.manage) return fail(set, 403, "only the aircraft's managers can change it");
      if (body.controller && !controllersFor(a.model).includes(body.controller)) return fail(set, 400, `${a.model} isn't flown with ${body.controller}`);
      const snChanged = (body.aircraftSn && body.aircraftSn.toUpperCase() !== a.aircraftSn) || (body.rcSn && body.rcSn.toUpperCase() !== a.rcSn);
      const [row] = await db
        .update(aircraft)
        .set({
          ...(body.name ? { name: body.name } : {}),
          ...(body.controller ? { controller: body.controller } : {}),
          ...(body.aircraftSn ? { aircraftSn: body.aircraftSn.toUpperCase() } : {}),
          ...(body.rcSn ? { rcSn: body.rcSn.toUpperCase() } : {}),
          // Other serial numbers = another controller/aircraft: the old login stops working.
          ...(snChanged ? { mqttTokenSha256: null, mqttTokenCreatedAt: null } : {}),
        })
        .where(eq(aircraft.id, a.id))
        .returning();
      if (body.aircraftSn && a.registryDeviceId) await db.update(devices).set({ serial_number: body.aircraftSn.toUpperCase() }).where(eq(devices.id, a.registryDeviceId));
      return view(row!);
    },
    { params: idP, query: teamQ, body: t.Object({ name: t.Optional(t.String({ minLength: 1, maxLength: 80 })), controller: t.Optional(oneOf(DJI_CONTROLLERS)), aircraftSn: t.Optional(SN), rcSn: t.Optional(SN) }), detail: { summary: "Rename an aircraft / set its serial numbers", tags: ["drones"] } },
  )
  .delete(
    "/api/orgs/:org/drones/aircraft/:id",
    async ({ request, set, params, query }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const a = await aircraftOf(c, params.id);
      if (!a) return fail(set, 404, "aircraft not found");
      if (!a.manage) return fail(set, 403, "only the aircraft's managers can remove it");
      await db.delete(aircraft).where(eq(aircraft.id, a.id));
      if (a.cameraId) await db.delete(streams).where(and(eq(streams.id, a.cameraId), eq(streams.kind, "drone")));
      return { ok: true };
    },
    { params: idP, query: teamQ, detail: { summary: "Remove an aircraft (its telemetry history stays with its registry device)", tags: ["drones"] } },
  )
  .post(
    "/api/orgs/:org/drones/aircraft/:id/pair",
    async ({ request, set, params, query }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const a = await aircraftOf(c, params.id);
      if (!a) return fail(set, 404, "aircraft not found");
      if (aircraftLink(a.model) === "rtmp") return fail(set, 409, "DJI Fly can't pair with zc8 (only enterprise aircraft on DJI Pilot 2 can): use its stream address for live video");
      if (!a.manage) return fail(set, 403, "only the aircraft's managers can pair its controller");
      for (let i = 0; i < 5; i++) {
        const code = String(Math.floor(100000 + Math.random() * 900000));
        try {
          await db.update(aircraft).set({ pairCode: code, pairCodeExpiresAt: new Date(Date.now() + 10 * 60_000) }).where(eq(aircraft.id, a.id));
          return { code, url: `${webUrl()}/dji`, expiresInMin: 10 };
        } catch {
          // unique clash with another aircraft's code: draw again
        }
      }
      return fail(set, 503, "try again");
    },
    { params: idP, query: teamQ, detail: { summary: "Pairing code for DJI Pilot 2 (zc8's /dji page)", tags: ["drones"] } },
  )
  // A DJI Fly aircraft's RTMP address (D65): typed once into DJI Fly (Transmission > Live Streaming
  // Platforms > RTMP). A plain address -- pub/{camera}-{key}, no "?" (DJI Fly mangles query strings);
  // the key never expires (rotate the gateway's key to revoke it). src/media/gateways.ts streamAddress.
  .post(
    "/api/orgs/:org/drones/aircraft/:id/stream-address",
    async ({ request, set, params, query }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const a = await aircraftOf(c, params.id);
      if (!a) return fail(set, 404, "aircraft not found");
      if (!a.operate) return fail(set, 403, "only the aircraft's team and operators can get its stream address");
      const addr = await streamAddress(await ensureCamera(a));
      if (!addr) return fail(set, 503, "no video gateway takes RTMP (Administration > Video gateways: set an RTMP URL your phone can reach)");
      await syncSoon(); // the gateway learns this aircraft's relay path
      return addr;
    },
    { params: idP, query: teamQ, detail: { summary: "RTMP address for DJI Fly (live video of a consumer aircraft)", tags: ["drones"] } },
  )
  .get(
    "/api/orgs/:org/drones/aircraft/:id/play",
    async ({ request, set, params, query }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const a = await aircraftOf(c, params.id);
      if (!a) return fail(set, 404, "aircraft not found");
      const info = await playInfo(await ensureCamera(a));
      if (!info) return fail(set, 503, "no video gateway takes drone video (Administration > Video gateways: set an RTMP URL)");
      return info;
    },
    { params: idP, query: teamQ, detail: { summary: "Play an aircraft's live video (WebRTC/HLS + token)", tags: ["drones"] } },
  )
  .post(
    "/api/orgs/:org/drones/aircraft/:id/live",
    async ({ request, set, params, query, body }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const a = await aircraftOf(c, params.id);
      if (!a) return fail(set, 404, "aircraft not found");
      if (!a.operate) return fail(set, 403, "only the aircraft's team and operators can start or stop its video");
      if (aircraftLink(a.model) === "rtmp") return fail(set, 409, "this aircraft streams from DJI Fly: paste its stream address into DJI Fly and start the live stream there");
      if (!a.mqttTokenSha256) return fail(set, 409, "pair the controller first");
      const sources = videoSources(a.liveCapacity, a.aircraftSn);
      const playing = (a.liveStatus ?? []).find((x) => x.status === 1)?.video_id;
      const videoId = body.videoId ?? (body.action === "stop" ? (playing ?? a.liveCommand?.videoId) : sources[0]?.videoId);
      if (!videoId) return fail(set, 409, "DJI Pilot 2 hasn't reported its cameras yet: open Pilot 2's camera view with the aircraft connected");
      if (body.videoId && sources.length && !sources.some((x) => x.videoId === body.videoId)) return fail(set, 400, "that video isn't one Pilot 2 offers");
      try {
        if (body.action === "stop") {
          await sendLive(a.id, "live_stop_push", videoId, { video_id: videoId });
          return { ok: true, videoId };
        }
        const push = await pushInfo(await ensureCamera(a));
        if (!push) return fail(set, 503, "no video gateway takes drone video (Administration > Video gateways: set an RTMP URL the controller reaches)");
        await sendLive(a.id, "live_start_push", videoId, { url_type: 1, url: push.url, video_id: videoId, video_quality: body.quality ?? 0 });
        return { ok: true, videoId, gateway: push.gateway };
      } catch (err) {
        return fail(set, 503, (err as Error).message);
      }
    },
    {
      params: idP,
      query: teamQ,
      body: t.Object({ action: oneOf(["start", "stop"] as const), videoId: t.Optional(t.String({ maxLength: 120 })), quality: t.Optional(t.Integer({ minimum: 0, maximum: 4 })) }),
      detail: { summary: "Start / stop an aircraft's live video (DJI Pilot 2 pushes RTMP to a video gateway)", tags: ["drones"] },
    },
  )
  .post(
    "/api/dji/pair",
    async ({ set, body }) => {
      // Pilot 2's webview has no zc8 session: the short-lived code is the credential. Cross-org by
      // nature (the code identifies the aircraft): owner pool, then the aircraft's own org only.
      const [a] = await ownerDb.select().from(aircraft).where(eq(aircraft.pairCode, body.code));
      if (!a || !a.pairCodeExpiresAt || a.pairCodeExpiresAt.getTime() < Date.now()) return fail(set, 400, "unknown or expired code");
      // The serial numbers come from Pilot 2 itself (platformGetRemoteControllerSN / AircraftSN); when
      // the aircraft already has them, they must match -- a code typed on another controller fails.
      const rcSn = (a.rcSn ?? body.rcSn ?? "").toUpperCase();
      const aircraftSn = (a.aircraftSn ?? body.aircraftSn ?? "").toUpperCase();
      if (!rcSn || !aircraftSn) return fail(set, 400, "turn the aircraft on and connect it to the controller, then try again (Pilot 2 must see both serial numbers)");
      if ((body.rcSn && body.rcSn.toUpperCase() !== rcSn) || (body.aircraftSn && body.aircraftSn.toUpperCase() !== aircraftSn))
        return fail(set, 409, "this controller/aircraft isn't the one registered for this code");
      const secret = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
      await ownerDb
        .update(aircraft)
        .set({ rcSn, aircraftSn, mqttTokenSha256: new Bun.CryptoHasher("sha256").update(secret).digest("hex"), mqttTokenCreatedAt: new Date(), pairCode: null, pairCodeExpiresAt: null })
        .where(eq(aircraft.id, a.id));
      if (a.registryDeviceId && !a.aircraftSn) await ownerDb.update(devices).set({ serial_number: aircraftSn }).where(eq(devices.id, a.registryDeviceId));
      const [appId, appKey, appLicense] = [setting("dji.appId"), setting("dji.appKey"), setting("dji.appLicense")];
      const license = appId && appKey && appLicense ? { appId, appKey, license: appLicense } : null;
      return {
        aircraft: { name: a.name, aircraftSn, rcSn },
        workspaceId: a.organizationId,
        license,
        mqtt: { host: pilotMqttUrl(), username: `zc8-${hex(a.id).slice(-8)}`, password: `zdj1_${hex(a.id)}_${secret}` },
        // Pilot 2's api module (route library over HTTPS, X-Auth-Token = the same credential) and ws module.
        api: { host: `${pilotApiUrl()}/api/dji`, ws: `${pilotApiUrl().replace(/^http/, "ws")}/api/dji/ws` },
      };
    },
    { body: t.Object({ code: t.String({ pattern: "^\\d{6}$" }), rcSn: t.Optional(SN), aircraftSn: t.Optional(SN) }), detail: { summary: "DJI Pilot 2 pairing (public; the code is the credential)", tags: ["drones"] } },
  )
  .get(
    "/api/orgs/:org/drones/aircraft/:id/flights",
    async ({ request, set, params, query }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const a = await aircraftOf(c, params.id);
      if (!a) return fail(set, 404, "aircraft not found");
      return db
        .select({
          id: flights.id,
          status: flights.status,
          startedAt: flights.startedAt,
          endedAt: flights.endedAt,
          distanceM: flights.distanceM,
          maxElevationM: flights.maxElevationM,
          batteryStart: flights.batteryStart,
          batteryEnd: flights.batteryEnd,
          authorization: flights.authorization,
          notes: flights.notes,
          createdAt: flights.createdAt,
        })
        .from(flights)
        .where(eq(flights.aircraftId, a.id))
        .orderBy(desc(flights.createdAt))
        .limit(200);
    },
    { params: idP, query: teamQ, detail: { summary: "An aircraft's flights", tags: ["drones"] } },
  )
  .post(
    "/api/orgs/:org/drones/aircraft/:id/flights",
    async ({ request, set, params, query, body }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const a = await aircraftOf(c, params.id);
      if (!a) return fail(set, 404, "aircraft not found");
      if (!a.operate) return fail(set, 403, "only the aircraft's team and operators can plan flights");
      const [row] = await db
        .insert(flights)
        .values({ organizationId: c.orgId, aircraftId: a.id, status: "planned", authorization: body.authorization ?? {}, routeId: body.routeId ?? null, notes: body.notes ?? null, createdBy: c.userId })
        .returning();
      set.status = 201;
      return row;
    },
    {
      params: idP,
      query: teamQ,
      body: t.Object({ authorization: t.Optional(authorizationT), routeId: t.Optional(t.Union([t.String({ format: "uuid" }), t.Null()])), notes: t.Optional(t.String({ maxLength: 2000 })) }),
      detail: { summary: "Plan a flight (authorization recorded before takeoff; the next takeoff becomes it)", tags: ["drones"] },
    },
  )
  .get(
    "/api/orgs/:org/drones/flights/:id",
    async ({ request, set, params, query }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const [f] = await db.select().from(flights).where(and(eq(flights.id, params.id), eq(flights.organizationId, c.orgId)));
      if (!f || !(await aircraftOf(c, f.aircraftId))) return fail(set, 404, "flight not found");
      return f;
    },
    { params: idP, query: teamQ, detail: { summary: "A flight with its track", tags: ["drones"] } },
  )
  .patch(
    "/api/orgs/:org/drones/flights/:id",
    async ({ request, set, params, query, body }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const [f] = await db.select().from(flights).where(and(eq(flights.id, params.id), eq(flights.organizationId, c.orgId)));
      const a = f && (await aircraftOf(c, f.aircraftId));
      if (!f || !a) return fail(set, 404, "flight not found");
      if (!a.operate) return fail(set, 403, "only the aircraft's team and operators can edit flights");
      const [row] = await db
        .update(flights)
        .set({ ...(body.authorization ? { authorization: body.authorization } : {}), ...(body.notes !== undefined ? { notes: body.notes } : {}) })
        .where(eq(flights.id, f.id))
        .returning({ id: flights.id });
      return row;
    },
    { params: idP, query: teamQ, body: t.Object({ authorization: t.Optional(authorizationT), notes: t.Optional(t.String({ maxLength: 2000 })) }), detail: { summary: "Edit a flight's authorization / notes", tags: ["drones"] } },
  )
  .post(
    "/api/orgs/:org/drones/routes",
    async ({ request, set, params, query, body }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const teamId = ownerFor(c, body.teamId);
      if (!mayOwn(c, teamId)) return fail(set, 403, "you can't create routes for that team");
      const { teamId: _t, ...rest } = body;
      const [row] = await db.insert(routes).values({ ...rest, organizationId: c.orgId, teamId, createdBy: c.userId }).returning();
      set.status = 201;
      return row;
    },
    { params: orgP, query: teamQ, body: routeBody, detail: { summary: "Create a route", tags: ["drones"] } },
  )
  .patch(
    "/api/orgs/:org/drones/routes/:id",
    async ({ request, set, params, query, body }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const [r] = await db.select().from(routes).where(and(eq(routes.id, params.id), eq(routes.organizationId, c.orgId)));
      if (!r || !c.allowsItem(r)) return fail(set, 404, "route not found");
      if (!itemRights(c, r).manage) return fail(set, 403, "only the route's managers can change it");
      const { teamId: _t, ...rest } = body;
      const [row] = await db
        .update(routes)
        .set({ ...rest, updatedAt: new Date(), version: r.version + 1 })
        .where(eq(routes.id, r.id))
        .returning();
      return row;
    },
    { params: idP, query: teamQ, body: t.Partial(routeBody), detail: { summary: "Change a route", tags: ["drones"] } },
  )
  .delete(
    "/api/orgs/:org/drones/routes/:id",
    async ({ request, set, params, query }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const [r] = await db.select().from(routes).where(and(eq(routes.id, params.id), eq(routes.organizationId, c.orgId)));
      if (!r || !c.allowsItem(r)) return fail(set, 404, "route not found");
      if (!itemRights(c, r).manage) return fail(set, 403, "only the route's managers can delete it");
      await db.delete(routes).where(eq(routes.id, r.id));
      return { ok: true };
    },
    { params: idP, query: teamQ, detail: { summary: "Delete a route", tags: ["drones"] } },
  )
  .get(
    "/api/orgs/:org/drones/routes/:id/kmz",
    async ({ request, set, params, query }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const [r] = await db.select().from(routes).where(and(eq(routes.id, params.id), eq(routes.organizationId, c.orgId)));
      if (!r || !c.allowsItem(r)) return fail(set, 404, "route not found");
      if (r.waypoints.length < 2) return fail(set, 400, "a route needs at least 2 waypoints");
      const [codes] = await db.select().from(modelCodes).where(and(eq(modelCodes.organizationId, c.orgId), eq(modelCodes.model, r.model)));
      if (!codes) return fail(set, 409, `zc8 doesn't know DJI's codes for ${r.model} yet: upload a route exported from DJI Pilot 2 for this aircraft once (Routes > Learn from a Pilot 2 route)`);
      const file = kmz(r, codes, "zc8");
      const name = r.name.replace(/[^\w.-]+/g, "_").slice(0, 60) || "route";
      return new Response(Buffer.from(file), { headers: { "content-type": "application/vnd.google-earth.kmz", "content-disposition": `attachment; filename="${name}.kmz"` } });
    },
    { params: idP, query: teamQ, detail: { summary: "A route as a DJI WPML KMZ (DJI Pilot 2 route library)", tags: ["drones"] } },
  )
  .post(
    "/api/orgs/:org/drones/models/:model/learn",
    async ({ request, set, params, query }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      if (!c.can("manage")) return fail(set, 403, "only the app's managers can do this");
      const buf = new Uint8Array(await request.arrayBuffer());
      if (!buf.length || buf.length > 20 * 1024 * 1024) return fail(set, 400, "send the KMZ file as the request body (up to 20 MB)");
      let codes;
      try {
        codes = learnCodes(buf);
      } catch (err) {
        return fail(set, 400, (err as Error).message);
      }
      await db
        .insert(modelCodes)
        .values({ organizationId: c.orgId, model: params.model, ...codes })
        .onConflictDoUpdate({ target: [modelCodes.organizationId, modelCodes.model], set: { ...codes, learnedAt: new Date() } });
      return { model: params.model, ...codes };
    },
    {
      params: t.Object({ org: t.String(), model: t.String({ pattern: "^[a-z0-9_]{2,40}$" }) }),
      query: teamQ,
      parse: "none",
      detail: { summary: "Learn an aircraft model's DJI codes from a Pilot 2 route (KMZ body)", tags: ["drones"] },
    },
  );
