// Cameras and recorders as devices (DECISIONS.md D71). A camera/recorder model in the catalog carries a
// `video` description (src/db/schema.ts ModelVideo); creating one makes, in one transaction:
//   camera    a registry device (kind camera) + its connection (security.video_endpoints, password
//             encrypted) + its stream (security.cameras kind rtsp, the RTSP source built from the model's
//             profile, linked by device_id) -- so it plays in Cameras and is a device in Devices
//   recorder  the DVR/NVR device + its connection, and per chosen channel a child device (parent_device_id,
//             channel) with its stream (the recorder's address + that channel)
//   POST /api/orgs/:org/tvs/probe     { model, host, httpPort?, username?, password? } -> what the device
//                                         says about itself (model, serial, MAC, firmware; read-only requests)
//                                         D74: read by a video gateway's zctv-agent (on the cameras' network,
//                                         over NATS) when one is online; apps/api reads it itself otherwise
//   POST /api/orgs/:org/tvs/discover  { agentId?, seconds? } -> the agent's ONVIF WS-Discovery: the
//                                         cameras/recorders answering on its network, marked when already added
//   POST /api/orgs/:org/tvs/devices   { model, name, host, ports, login, channels?, teamId?, assetId?, cameraId?, ... }
//                                         cameraId: an existing Cameras-app entry (RTSP, no device yet) becomes this
//                                         camera's stream instead of a new one -- its source is rebuilt from the model
// Who: the Cameras app's creators (org owners/admins, team leads / manager grants for their teams).
import { Elysia, t } from "elysia";
import { registerDevice } from "../devices/register";
import { and, eq } from "drizzle-orm";
import { db } from "../db/client";
import { deviceModelSensors, deviceModels, devices, sensors, type ModelVideo } from "../db/schema";
import { streams, tvEndpoints } from "../db/tv/schema";
import { itemRights, mayOwn, ownerChoices, ownerFor } from "../access/app-view";
import { checkLimit } from "../billing/limits";
import { encryptSecret } from "../lib/secrets";
import { syncSoon, withoutCredentials } from "../tv/agents";
import { modelMatches, probe, ProbeError, rtspUrl, type DeviceInfo, type Endpoint } from "../cameras/profiles";
import { access, badAgent } from "./tvs";
import { ownerDb } from "../db/client";
import { tvAgents } from "../db/tv/agents";
import { zctvCommand } from "../tv/agent";

// The gateway whose agent should do a device read for this org: the one asked for (if the org may use
// it), else an online one of the org's own, else an online shared one. Only agents on NATS (agent_state).
async function pickAgent(orgId: string, agentId?: string | null) {
  const rows = await ownerDb.select({ id: tvAgents.id, name: tvAgents.name, organizationId: tvAgents.organizationId, agentState: tvAgents.agentState, enabled: tvAgents.enabled }).from(tvAgents);
  const usable = rows.filter((g) => g.enabled && (g.organizationId === null || g.organizationId === orgId));
  if (agentId) return usable.find((g) => g.id === agentId) ?? null;
  const online = usable.filter((g) => g.agentState === "online");
  return online.find((g) => g.organizationId === orgId) ?? online[0] ?? null;
}

type Set = { status?: number | string };
const fail = (set: Set, status: number, error: string) => ((set.status = status), { error });

async function videoModel(code: string) {
  const [m] = await db.select().from(deviceModels).where(eq(deviceModels.code, code));
  return m && m.video && (m.kind === "camera" || m.kind === "recorder") ? { ...m, video: m.video as ModelVideo } : null;
}

// host: an IP or DNS name the video gateway (and, for probing, apps/api) can reach -- no scheme, path or port.
const host = t.String({ minLength: 1, maxLength: 253, pattern: "^[A-Za-z0-9.:\\-\\[\\]]+$" });
const port = t.Integer({ minimum: 1, maximum: 65535 });
const login = { username: t.Optional(t.String({ maxLength: 120 })), password: t.Optional(t.String({ maxLength: 200 })) };
const orgP = t.Object({ org: t.String() });
const teamQ = t.Object({ team: t.Optional(t.String({ maxLength: 80 })) });

export const videoDeviceRoutes = new Elysia()
  .post(
    "/api/orgs/:org/tvs/probe",
    async ({ request, set, params, query, body: b }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const choices = ownerChoices(c);
      if (!choices.org && !choices.teams.size) return fail(set, 403, "only people who can add cameras can read one");
      const m = await videoModel(b.model);
      if (!m) return fail(set, 400, `${b.model} isn't a camera or recorder model`);
      const httpPort = b.httpPort ?? m.video.httpPort;
      const gw = await pickAgent(c.orgId, b.agentId);
      if (gw) {
        const r = await zctvCommand(gw.id, "probe", { profile: m.video.profile, host: b.host, httpPort, username: b.username ?? "", password: b.password ?? "" }, 20_000);
        if (r.ok) return { info: r.data as DeviceInfo, matches: modelMatches(m.code, (r.data as DeviceInfo).model), via: gw.name };
        if (r.code === "auth" || r.code === "unreachable" || r.code === "unsupported") return fail(set, r.code === "auth" ? 401 : 502, `${r.error} (read by ${gw.name})`);
        // the agent is gone or too old to probe: apps/api tries itself below
      }
      try {
        const info = await probe(m.video.profile, { host: b.host, rtspPort: m.video.rtspPort, httpPort, username: b.username ?? null, password: b.password ?? null });
        return { info, matches: modelMatches(m.code, info.model), via: null };
      } catch (e) {
        if (e instanceof ProbeError) return fail(set, e.code === "auth" ? 401 : 502, e.message);
        throw e;
      }
    },
    { params: orgP, query: teamQ, body: t.Object({ model: t.String({ maxLength: 80 }), host, httpPort: t.Optional(port), ...login, agentId: t.Optional(t.String({ format: "uuid" })) }), detail: { summary: "Read a camera/recorder's own identity (model, serial, MAC, firmware)", tags: ["cameras"] } },
  )
  .post(
    "/api/orgs/:org/tvs/discover",
    async ({ request, set, params, query, body: b }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const choices = ownerChoices(c);
      if (!choices.org && !choices.teams.size) return fail(set, 403, "only people who can add cameras can search for them");
      const gw = await pickAgent(c.orgId, b.agentId);
      if (!gw) return fail(set, 409, "no video gateway agent is online on NATS to search its network");
      const r = await zctvCommand(gw.id, "discover", { seconds: b.seconds ?? 4 }, 30_000);
      if (!r.ok) return fail(set, r.code === "offline" ? 409 : 502, r.error ?? "the search failed");
      type Found = { ip: string; xaddrs: string[]; name?: string; hardware?: string; mac?: string; location?: string; urn?: string };
      const list = (Array.isArray(r.data) ? r.data : []) as Found[];
      // already added? by address (connection host) or MAC (the device's own)
      const eps = await db.select({ host: tvEndpoints.host, deviceId: tvEndpoints.deviceId }).from(tvEndpoints);
      const macs = await db.select({ id: devices.id, mac: devices.mac_address }).from(devices).where(eq(devices.organization_id, c.orgId));
      const byHost = new Map(eps.map((e) => [e.host.toLowerCase(), e.deviceId]));
      const byMac = new Map(macs.filter((d) => d.mac).map((d) => [d.mac!.toLowerCase(), d.id]));
      return {
        gateway: gw.name,
        found: list.map((f) => ({ ...f, deviceId: byHost.get(f.ip?.toLowerCase()) ?? (f.mac ? byMac.get(f.mac.toLowerCase()) : undefined) ?? null })),
      };
    },
    { params: orgP, query: teamQ, body: t.Object({ agentId: t.Optional(t.String({ format: "uuid" })), seconds: t.Optional(t.Integer({ minimum: 1, maximum: 10 })) }), detail: { summary: "Find cameras/recorders on a gateway agent's network (ONVIF WS-Discovery)", tags: ["cameras"] } },
  )
  .post(
    "/api/orgs/:org/tvs/devices",
    async ({ request, set, params, query, body: b }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const teamId = ownerFor(c, b.teamId);
      if (!mayOwn(c, teamId)) return fail(set, 403, "you can't add cameras for that team");
      const m = await videoModel(b.model);
      if (!m) return fail(set, 400, `${b.model} isn't a camera or recorder model`);
      const recorder = m.kind === "recorder";
      const channels = recorder ? (b.channels ?? []) : [{ channel: 1, name: b.name }];
      if (recorder && !channels.length) return fail(set, 400, "pick at least one channel of the recorder");
      if (channels.some((ch) => ch.channel < 1 || ch.channel > m.video.channels)) return fail(set, 400, `${m.name} has channels 1-${m.video.channels}`);
      if (new Set(channels.map((ch) => ch.channel)).size !== channels.length) return fail(set, 400, "a channel is listed twice");
      const badGw = await badAgent(c.orgId, b.agentId);
      if (badGw) return fail(set, 400, badGw);
      let existing: typeof streams.$inferSelect | undefined;
      if (b.cameraId) {
        if (recorder) return fail(set, 400, "an existing camera entry can only become a camera, not a recorder");
        [existing] = await db.select().from(streams).where(and(eq(streams.id, b.cameraId), eq(streams.organizationId, c.orgId)));
        if (!existing || !itemRights(c, existing).manage) return fail(set, 404, "camera entry not found (or you can't manage it)");
        if (existing.kind !== "rtsp" || existing.deviceId) return fail(set, 400, "only an RTSP camera entry without a device can be attached");
      }
      for (let i = 0; i < (recorder ? 1 + channels.length : 1); i++) {
        const limit = await checkLimit(c.orgId, "devices");
        if (limit) return fail(set, 403, limit);
      }
      const visibility = b.visibility ?? (teamId && c.team?.id === teamId ? "team" : "org");
      if (visibility === "team" && !teamId) return fail(set, 400, "a camera restricted to a team needs a team");
      const ep: Endpoint = { host: b.host, rtspPort: b.rtspPort ?? m.video.rtspPort, httpPort: b.httpPort ?? m.video.httpPort, username: b.username || null, password: b.password || null };
      const info = b.info ?? null;
      const types = await db.select({ type: deviceModelSensors.sensor_type }).from(deviceModelSensors).where(eq(deviceModelSensors.device_model_id, m.id));

      const out = await db.transaction(async (tx) => {
        const base = { organization_id: c.orgId, device_model: m.code, device_type: m.device_type, team_id: teamId, visibility, created_by: c.userId };
        // D88: the one way in (sensors are added per channel below)
        const main = await registerDevice(tx, {
          orgId: c.orgId,
          model: m.code,
          via: "video",
          createdBy: c.userId,
          teamId,
          visibility,
          assetId: b.assetId ?? null,
          serial: info?.serial ?? null,
          mac: info?.mac ?? null,
          metadata: { name: b.name, ...(b.housing ? { housing: b.housing } : {}), ...(info?.firmware ? { firmware: info.firmware } : {}) },
          catalogSensors: false,
          skipLimit: true, // checked above
        });
        await tx.insert(tvEndpoints).values({ deviceId: main!.id, organizationId: c.orgId, host: ep.host, rtspPort: ep.rtspPort, httpPort: ep.httpPort, username: ep.username, passwordEnc: ep.password ? encryptSecret(ep.password) : null, info: info as Record<string, string> | null, infoAt: info ? new Date() : null });
        const made: { deviceId: string; cameraId: string; channel: number }[] = [];
        for (const ch of channels) {
          let deviceId = main!.id;
          if (recorder) {
            const d = await registerDevice(tx, {
              orgId: c.orgId,
              model: m.code,
              via: "video",
              createdBy: c.userId,
              kind: "camera",
              teamId,
              visibility,
              parentDeviceId: main.id,
              channel: ch.channel,
              assetId: ch.assetId ?? b.assetId ?? null,
              metadata: { name: ch.name },
              catalogSensors: false,
              skipLimit: true,
            });
            deviceId = d!.id;
          }
          if (types.length) await tx.insert(sensors).values(types.map((x) => ({ organization_id: c.orgId, device_id: deviceId, sensor_type: x.type })));
          // the model's live stream (normally the sub-stream), or the main one when the camera has its sub-stream off
          const src = rtspUrl(m.video, ep, ch.channel, info?.subStream === false ? "main" : m.video.live);
          const [cam] = existing
            ? await tx.update(streams).set({ deviceId, url: withoutCredentials(src), sourceEnc: encryptSecret(src) }).where(eq(streams.id, existing.id)).returning()
            : await tx
                .insert(streams)
                .values({ organizationId: c.orgId, teamId, visibility, deviceId, name: ch.name, location: b.location ?? null, assetId: ch.assetId ?? b.assetId ?? null, kind: "rtsp", url: withoutCredentials(src), sourceEnc: encryptSecret(src), agentId: b.agentId ?? null })
                .returning();
          made.push({ deviceId, cameraId: cam!.id, channel: ch.channel });
        }
        return { deviceId: main!.id, kind: m.kind, cameras: made };
      });
      syncSoon();
      set.status = 201;
      return out;
    },
    {
      params: orgP,
      query: teamQ,
      body: t.Object({
        model: t.String({ maxLength: 80 }),
        name: t.String({ minLength: 1, maxLength: 80 }),
        host,
        rtspPort: t.Optional(port),
        httpPort: t.Optional(port),
        ...login,
        // the housing a maker's letter names (Intelbras B = bullet, D = dome): inventory only
        housing: t.Optional(t.String({ maxLength: 40 })),
        location: t.Optional(t.Union([t.String({ maxLength: 120 }), t.Null()])),
        assetId: t.Optional(t.Union([t.String({ format: "uuid" }), t.Null()])),
        teamId: t.Optional(t.Union([t.String({ format: "uuid" }), t.Null()])),
        visibility: t.Optional(t.Union([t.Literal("org"), t.Literal("team")])),
        agentId: t.Optional(t.Union([t.String({ format: "uuid" }), t.Null()])),
        cameraId: t.Optional(t.String({ format: "uuid" })),
        // a recorder's channels to add (each becomes a camera device + stream)
        channels: t.Optional(t.Array(t.Object({ channel: t.Integer({ minimum: 1, maximum: 256 }), name: t.String({ minLength: 1, maxLength: 80 }), assetId: t.Optional(t.Union([t.String({ format: "uuid" }), t.Null()])) }), { maxItems: 256 })),
        // what /probe returned, kept with the device (serial, MAC, firmware)
        info: t.Optional(t.Object({ model: t.Optional(t.String()), vendor: t.Optional(t.String()), serial: t.Optional(t.String()), mac: t.Optional(t.String()), firmware: t.Optional(t.String()), channels: t.Optional(t.Number()), subStream: t.Optional(t.Boolean()) })),
      }),
      detail: { summary: "Add a camera or recorder (device + connection + stream(s))", tags: ["cameras"] },
    },
  );
