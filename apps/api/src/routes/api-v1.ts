// Public API for external platforms (DECISIONS.md D48) -- an org API key (src/access/api-keys.ts),
// no browser session. Open standards only, so nobody is locked in: JSON over HTTPS, Server-Sent
// Events for live data; data can also leave through output services (webhooks, MQTT, InfluxDB --
// services/output/*) and devices can report over MQTT, HTTP or NATS (services/input/*).
//
//   POST /api/v1/token  { key: "zpk1_..." }                 browser apps (D90): a 15-minute read+stream token for
//                                                                      the key's devices, from an origin the key allows
//   GET  /api/v1/devices                                   [read]     the org's devices + sensor types
//   GET  /api/v1/devices/:id/latest?types=a,b              [read]     newest value per sensor type
//   GET  /api/v1/devices/:id/series?types=&from=&to=&points=  [read]  min/avg/max per bucket (a window
//                                                                      of up to 92 days, ~points buckets)
//   GET  /api/v1/stream?devices=a,b                        [stream]   SSE: every reading as it arrives
//   POST /api/v1/devices/:id/commands  { command, params? } [commands] queue a command (LoRaWAN / NATS)
//   GET  /api/v1/commands/:id                              [commands] its status
//   GET  /api/v1/sensor-types                              [read]     every sensor type's SI unit and kind (D86): what
//                                                                      a value means, for your UI (never sent with readings)
//   GET  /api/v1/streams                                   [video]    the org's video streams (D90)
//   GET  /api/v1/streams/:id/play                          [video]    10-minute links for one stream: WebRTC (WHEP),
//                                                                      HLS, RTSP (local network), SRT (internet)
//
// Times: ISO 8601 or epoch ms in, epoch ms out. Each replica serves its own streams (it subscribes
// to the readings on NATS), so streams scale with the API.
import { Elysia, t } from "elysia";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "../db/client";
import { commands, devices, sensors } from "../db/schema";
import { commandJobs } from "../db/lns/schema";
import { mayReadDevice, requireKey, type KeyAccess } from "../access/api-keys";
import { DEV_TOKEN_TTL_MS, exchange } from "../access/dev-tokens";
import { latestValues } from "../energy/overview";
import { queryBuckets } from "./timeseries";
import { LOCAL_ORIGIN } from "../data/aggregates";
import { CommandError, sendCommand } from "../lns/engine";
import { natsAvailable, natsConnection } from "../lib/nats";
import { streams } from "../db/tv/schema";
import { externalPlay } from "../tv/agents";
import { recordUsage, usageGate } from "../billing/usage";
import { VOCABULARY } from "../registry/vocabulary";

const BUCKETS = [1, 5, 10, 30, 60, 300, 900, 1800, 3600, 21_600, 86_400];
const MAX_SPAN = 92 * 86_400_000;
const time = (v: string | undefined, fallback: number) => {
  if (!v) return fallback;
  const n = /^\d+$/.test(v) ? Number(v) : Date.parse(v);
  return Number.isFinite(n) ? n : NaN;
};
const list = (v: string | undefined) => (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type Set = { status?: number | string };
const fail = (set: Set, status: number, error: string) => {
  set.status = status;
  return { error };
};

// A device of the key's org that the key may read (browser tokens: only their key's devices, D90).
async function orgDevice(k: KeyAccess, id: string) {
  if (!UUID.test(id) || !mayReadDevice(k, id)) return null;
  const [d] = await db.select().from(devices).where(and(eq(devices.id, id), eq(devices.organization_id, k.orgId)));
  return d ?? null;
}

export const apiV1Routes = new Elysia({ prefix: "/api/v1" })
  // D90: a browser app trades its publishable key (zpk1_) for a 15-minute token, from an origin the key allows.
  .post(
    "/token",
    async ({ request, set, body }) => {
      const r = await exchange(body.key, request.headers.get("origin"));
      if ("error" in r) return fail(set, r.status, r.error);
      return { token: r.token, expiresAt: r.expiresAt, expiresIn: DEV_TOKEN_TTL_MS / 1000, devices: r.devices };
    },
    { body: t.Object({ key: t.String({ maxLength: 100 }) }), detail: { summary: "Exchange a publishable key for a 15-minute read token (browser apps)", tags: ["api-v1"] } },
  )
  .get(
    "/devices",
    async ({ request, set }) => {
      const k = await requireKey(request, set, "read");
      if ("error" in k) return k;
      const [rows, sens] = await Promise.all([
        db.select().from(devices).where(k.devices ? and(eq(devices.organization_id, k.orgId), inArray(devices.id, k.devices.length ? k.devices : ["00000000-0000-0000-0000-000000000000"])) : eq(devices.organization_id, k.orgId)),
        db.select({ deviceId: sensors.device_id, type: sensors.sensor_type }).from(sensors).where(eq(sensors.organization_id, k.orgId)),
      ]);
      const types = new Map<string, string[]>();
      for (const s of sens) if (s.deviceId) types.set(s.deviceId, [...(types.get(s.deviceId) ?? []), s.type]);
      return {
        devices: rows.map((d) => ({
          id: d.id,
          model: d.device_model,
          kind: d.kind,
          enabled: d.allow,
          devEui: d.dev_eui,
          gatewayId: d.gateway_id,
          serial: d.serial_number,
          assetId: d.asset_id,
          sensorTypes: [...new Set(types.get(d.id) ?? [])].sort(),
        })),
      };
    },
    { detail: { summary: "Devices of the key's org", tags: ["api-v1"] } },
  )
  .get(
    "/devices/:id/latest",
    async ({ request, set, params, query }) => {
      const k = await requireKey(request, set, "read");
      if ("error" in k) return k;
      const d = await orgDevice(k, params.id);
      if (!d) return fail(set, 404, "device not found");
      let types = list(query.types);
      if (!types.length) types = (await db.select({ type: sensors.sensor_type }).from(sensors).where(eq(sensors.device_id, d.id))).map((s) => s.type);
      const latest = (await latestValues(k.orgSlug, [d.id], types, new Date())).get(d.id) ?? new Map();
      return { device: d.id, values: Object.fromEntries([...latest].map(([type, v]) => [type, { value: v.v, t: v.t }])) };
    },
    { params: t.Object({ id: t.String() }), query: t.Object({ types: t.Optional(t.String({ maxLength: 2000 })) }), detail: { summary: "Newest value of each sensor type", tags: ["api-v1"] } },
  )
  .get(
    "/devices/:id/series",
    async ({ request, set, params, query }) => {
      const k = await requireKey(request, set, "read");
      if ("error" in k) return k;
      const d = await orgDevice(k, params.id);
      if (!d) return fail(set, 404, "device not found");
      const to = time(query.to, Date.now());
      const from = time(query.from, to - 86_400_000);
      if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from || to - from > MAX_SPAN) return fail(set, 400, "from/to: ISO or epoch ms, from < to, at most 92 days");
      const types = list(query.types);
      if (!types.length) return fail(set, 400, "types: one or more sensor types (GET /api/v1/devices lists them)");
      const points = Math.min(5000, Math.max(10, Number(query.points) || 500));
      const bucketSec = BUCKETS.find((b) => (to - from) / (b * 1000) <= points) ?? 86_400;
      const rows = await queryBuckets(k.orgSlug, { deviceIds: [d.id], sensorTypes: types, start: from, end: to, bucketSec, originMs: LOCAL_ORIGIN });
      const series: Record<string, { t: number; min: number; avg: number; max: number; n: number }[]> = {};
      for (const r of rows) (series[r.sensorType] ??= []).push({ t: r.t, min: r.min, avg: r.avg, max: r.max, n: r.n });
      return { device: d.id, from, to, bucketSec, series };
    },
    {
      params: t.Object({ id: t.String() }),
      query: t.Object({ types: t.Optional(t.String({ maxLength: 2000 })), from: t.Optional(t.String({ maxLength: 40 })), to: t.Optional(t.String({ maxLength: 40 })), points: t.Optional(t.String({ maxLength: 5 })) }),
      detail: { summary: "History as min/avg/max buckets", tags: ["api-v1"] },
    },
  )
  .get(
    "/stream",
    async ({ request, set, query }) => {
      const k = await requireKey(request, set, "stream");
      if ("error" in k) return k;
      if (!natsAvailable()) return fail(set, 503, "live data isn't available on this installation (NATS not configured)");
      const ids = list(query.devices);
      if (!ids.length || ids.length > 100 || ids.some((i) => !UUID.test(i))) return fail(set, 400, "devices: 1-100 device ids");
      const mine = (await db.select({ id: devices.id }).from(devices).where(and(eq(devices.organization_id, k.orgId), inArray(devices.id, ids)))).map((d) => d.id).filter((id) => mayReadDevice(k, id));
      if (!mine.length) return fail(set, 404, "none of these devices belong to this org");
      const nc = await natsConnection();
      const org = k.orgId.replaceAll("-", "");
      const enc = new TextEncoder();
      const subs: { unsubscribe(): void }[] = [];
      let beat: ReturnType<typeof setInterval> | null = null;
      const stop = () => {
        for (const s of subs.splice(0)) s.unsubscribe();
        if (beat) clearInterval(beat);
        beat = null;
      };
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const send = (s: string) => {
            try {
              controller.enqueue(enc.encode(s));
            } catch {
              stop();
            }
          };
          send("retry: 3000\n\n");
          for (const id of mine) {
            subs.push(
              nc.subscribe(`rt.${org}.*.*.${id.replaceAll("-", "")}`, {
                callback: (err, msg) => {
                  if (err) return;
                  try {
                    const p = msg.json<{ sensor_type: string; value: number; timestamp: string }>();
                    send(`data: ${JSON.stringify({ device: id, sensorType: p.sensor_type, value: p.value, t: Date.parse(p.timestamp) })}\n\n`);
                  } catch {
                    // not a reading
                  }
                },
              }),
            );
          }
          beat = setInterval(() => send(": hb\n\n"), 15_000);
          request.signal.addEventListener("abort", () => {
            stop();
            try {
              controller.close();
            } catch {
              /* closed */
            }
          });
        },
        cancel: stop,
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", connection: "keep-alive", "x-accel-buffering": "no" } });
    },
    { query: t.Object({ devices: t.String({ maxLength: 4000 }) }), detail: { summary: "Live readings (Server-Sent Events)", tags: ["api-v1"] } },
  )
  .post(
    "/devices/:id/commands",
    async ({ request, set, params, body }) => {
      const k = await requireKey(request, set, "commands");
      if ("error" in k) return k;
      const d = await orgDevice(k, params.id);
      if (!d) return fail(set, 404, "device not found");
      try {
        const r = await sendCommand({ device: d, userId: null, source: "manual", name: body.command, params: body.params });
        set.status = 202;
        return r.kind === "nats" ? { id: r.commandId, transport: "nats", status: "dispatched" } : { id: r.job.id, transport: "lorawan", status: r.job.status, error: r.job.error };
      } catch (err) {
        if (err instanceof CommandError) return fail(set, 400, err.message);
        throw err;
      }
    },
    { params: t.Object({ id: t.String() }), body: t.Object({ command: t.String({ maxLength: 60 }), params: t.Optional(t.Record(t.String(), t.Any())) }), detail: { summary: "Send a command to a device", tags: ["api-v1"] } },
  )
  .get(
    "/commands/:id",
    async ({ request, set, params }) => {
      const k = await requireKey(request, set, "commands");
      if ("error" in k) return k;
      if (!UUID.test(params.id)) return fail(set, 404, "command not found");
      const [c] = await db.select().from(commands).where(and(eq(commands.id, params.id), eq(commands.organization_id, k.orgId)));
      if (c) return { id: c.id, transport: "nats", device: c.device_id, command: c.name, status: c.status, error: c.error };
      const [j] = await db.select().from(commandJobs).where(and(eq(commandJobs.id, params.id), eq(commandJobs.organizationId, k.orgId)));
      if (j) return { id: j.id, transport: "lorawan", device: j.registryDeviceId, command: j.label, status: j.status, error: j.error };
      return fail(set, 404, "command not found");
    },
    { params: t.Object({ id: t.String() }), detail: { summary: "A command's status", tags: ["api-v1"] } },
  )
  .get(
    "/sensor-types",
    async ({ request, set }) => {
      const k = await requireKey(request, set, "read");
      if ("error" in k) return k;
      return { sensorTypes: Object.entries(VOCABULARY).map(([code, v]) => ({ code, unit: v.unit ?? null, kind: v.kind, valueType: v.value_type ?? null, personal: !!v.personal })) };
    },
    { detail: { summary: "Sensor types with their SI unit and kind", tags: ["api-v1"] } },
  )
  .get(
    "/streams",
    async ({ request, set }) => {
      const k = await requireKey(request, set, "video");
      if ("error" in k) return k;
      const rows = await db.select({ id: streams.id, name: streams.name, kind: streams.kind, location: streams.location, deviceId: streams.deviceId, assetId: streams.assetId }).from(streams).where(eq(streams.organizationId, k.orgId));
      return { streams: rows };
    },
    { detail: { summary: "The org's video streams", tags: ["api-v1"] } },
  )
  .get(
    "/streams/:id/play",
    async ({ request, set, params }) => {
      const k = await requireKey(request, set, "video");
      if ("error" in k) return k;
      if (!UUID.test(params.id)) return fail(set, 404, "stream not found");
      const [st] = await db.select({ id: streams.id }).from(streams).where(and(eq(streams.id, params.id), eq(streams.organizationId, k.orgId)));
      if (!st) return fail(set, 404, "stream not found");
      const gate = await usageGate(k.orgId, "video.minutes");
      if (gate) return fail(set, 402, gate);
      const play = await externalPlay(st.id, 600);
      if (!play) return fail(set, 503, "no TV agent carries this stream right now");
      // D91: each link is good for up to 10 minutes of viewing; the SDK renews while it plays
      await recordUsage(k.orgId, "video.minutes", 10);
      return { stream: st.id, ...play };
    },
    { params: t.Object({ id: t.String() }), detail: { summary: "10-minute play links for one stream (WebRTC, HLS, RTSP, SRT)", tags: ["api-v1"] } },
  );
