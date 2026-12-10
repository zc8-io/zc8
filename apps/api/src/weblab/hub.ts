// Live side of WebLab (DECISIONS.md D36): per rig, the latest frames (a ring buffer the page opens
// with), the browsers watching it (SSE), and -- for driver "sim" -- the simulated plant itself.
//
// Events to watchers:
//   { type: "frame", t, v }   a reading (5 Hz)
//   { type: "state" }         control queue / parameters / command log changed: refetch the state
//   { type: "watchers", n }   how many are watching (someone opened or closed the page)
//
// Frames come from the simulator (driver "sim") or, for driver "device", from the rig's ESP32: it
// publishes JSON frames to ingest.{org}.{device}; the parser decodes them (go-parse
// devices/imt/weblab.go: key -> wl_* sensor_type) and fans each record out on
// rt.{org}.{team}.{vis}.{device}, which every API replica subscribes to here (api NATS user: sub
// rt.>, D36 migration) and turns back into frames.
//
// Any number of replicas (D48): everything one replica decides reaches all of them over the
// replica bus (src/lib/bus.ts, NATS api.weblab.{rig}.*) -- simulated plants run on the job leader
// only and publish their frames; parameters, state signals, rig reloads and session expiry are
// broadcast; each replica announces how many browsers it serves and every replica sums them. A
// browser's SSE stream can therefore land on any replica.
import { eq } from "drizzle-orm";
import { ownerDb } from "../db/client";
import { type Rig, rigs } from "../db/weblab/schema";
import { KINDS } from "./kinds";
import { type Frame, type Plant, makePlant } from "./sim";
import { natsAvailable, natsConnection } from "../lib/nats";
import { REPLICA_ID, busPublish, busSubscribe } from "../lib/bus";
import { isJobLeader } from "../jobs/leader";

export type HubEvent = { type: "frame"; t: number; v: Record<string, number> } | { type: "state" } | { type: "watchers"; n: number };
type Listener = (e: HubEvent) => void;

const HISTORY_MS = 15 * 60_000;
const HISTORY_EVERY_MS = 500; // history keeps 2 Hz; watchers get every frame
const FRAME_EVERY_MS = 200;
const STEP_MS = 50;

type Runtime = {
  rig: Pick<Rig, "id" | "organizationId" | "kind" | "driver" | "enabled" | "deviceId">;
  params: Record<string, unknown>;
  plant: Plant | null;
  history: Frame[];
  last: Frame | null;
  lastHistoryAt: number;
  lastFrameAt: number;
  listeners: Set<Listener>;
  expiry: ReturnType<typeof setTimeout> | null;
  // driver "device": the rt.* subscription, the frame being assembled, the epoch the rig reports.
  sub: { unsubscribe(): void; key: string } | null;
  pending: { t: number; v: Record<string, number>; timer: ReturnType<typeof setTimeout> | null } | null;
  rigEpoch: number | null;
};

const runtimes = new Map<string, Runtime>();
let loop: ReturnType<typeof setInterval> | null = null;
let onExpire: ((rigId: string) => void) | null = null;

// Simulated plants run in one place: the job leader (or the only process, without NATS).
const runsSims = () => !natsAvailable() || isJobLeader();

function ensureLoop() {
  if (loop) return;
  let prev = performance.now();
  loop = setInterval(() => {
    const now = performance.now();
    const dt = Math.min(0.5, (now - prev) / 1000);
    prev = now;
    const t = Date.now();
    if (!runsSims()) return;
    for (const r of runtimes.values()) {
      if (!r.plant || !r.rig.enabled) continue;
      const raw = r.plant.step(dt, r.params);
      const v: Record<string, number> = {};
      // Non-finite = "not applicable now" (no setpoint in manual mode, no target in speed mode).
      for (const k in raw) if (Number.isFinite(raw[k])) v[k] = Math.round(raw[k]! * 1000) / 1000;
      if (t - r.lastFrameAt >= FRAME_EVERY_MS) {
        r.lastFrameAt = t;
        busPublish(`weblab.${r.rig.id}.frame`, { t, v });
      }
    }
  }, STEP_MS);
}

function publishFrame(r: Runtime, f: Frame) {
  r.last = f;
  if (f.t - r.lastHistoryAt >= HISTORY_EVERY_MS) {
    r.lastHistoryAt = f.t;
    r.history.push(f);
    const cut = f.t - HISTORY_MS;
    let i = 0;
    while (i < r.history.length && r.history[i]!.t < cut) i++;
    if (i) r.history.splice(0, i);
  }
  for (const l of r.listeners) l({ type: "frame", t: f.t, v: f.v });
}

function load(rig: Rig): Runtime {
  let r = runtimes.get(rig.id);
  const params = { ...KINDS[rig.kind].defaults, ...rig.params };
  if (!r) {
    r = { rig, params, plant: null, history: [], last: null, lastHistoryAt: 0, lastFrameAt: 0, listeners: new Set(), expiry: null, sub: null, pending: null, rigEpoch: null };
    runtimes.set(rig.id, r);
  }
  r.rig = rig;
  r.params = params;
  r.plant = rig.driver === "sim" ? (r.plant ?? makePlant(rig.kind)) : null;
  if (r.plant) ensureLoop();
  void watchDevice(r);
  return r;
}

// driver "device": follow the rig's ESP32 on rt.{org}.*.*.{device} (team/visibility don't matter:
// the device id is unique). One RtPoint per record; records of one sample share a timestamp, so
// they are gathered into one frame (flushed when the timestamp changes, or 50 ms later).
async function watchDevice(r: Runtime) {
  const want = r.rig.driver === "device" && r.rig.deviceId && natsAvailable() ? `rt.${r.rig.organizationId.replaceAll("-", "")}.*.*.${r.rig.deviceId.replaceAll("-", "")}` : null;
  if (r.sub?.key === want) return;
  r.sub?.unsubscribe();
  r.sub = null;
  if (!want) return;
  const bySensor = new Map(KINDS[r.rig.kind].values.map(([key, , sensor]) => [sensor, key]));
  const flush = () => {
    const p = r.pending;
    r.pending = null;
    if (p?.timer) clearTimeout(p.timer);
    if (p && Object.keys(p.v).length) publishFrame(r, { t: p.t, v: p.v });
  };
  try {
    const nc = await natsConnection();
    const sub = nc.subscribe(want, {
      callback: (err, msg) => {
        if (err) return;
        let pt: { sensor_type?: string; value?: unknown; timestamp?: string };
        try {
          pt = msg.json();
        } catch {
          return;
        }
        const t = pt.timestamp ? Date.parse(pt.timestamp) : Date.now();
        if (pt.sensor_type === "wl_epoch") {
          r.rigEpoch = Number(pt.value);
          return;
        }
        const key = pt.sensor_type ? bySensor.get(pt.sensor_type) : undefined;
        const v = typeof pt.value === "number" ? pt.value : typeof pt.value === "boolean" ? Number(pt.value) : NaN;
        if (!key || !Number.isFinite(v) || !Number.isFinite(t)) return;
        if (r.pending && r.pending.t !== t) flush();
        r.pending ??= { t, v: {}, timer: setTimeout(flush, 50) };
        r.pending.v[key] = Math.round(v * 1000) / 1000;
      },
    });
    r.sub = { key: want, unsubscribe: () => sub.unsubscribe() };
  } catch (err) {
    console.warn(`[weblab] rig ${r.rig.id}: can't follow its device on NATS:`, (err as Error).message);
  }
}

// The control-session epoch the rig itself last reported (device rigs; null = unknown).
export const rigEpoch = (rigId: string) => runtimes.get(rigId)?.rigEpoch ?? null;

// A rig this process hasn't loaded yet (created by a script or another replica): load it now.
export function ensureRig(rig: Rig) {
  if (!runtimes.has(rig.id)) load(rig);
}

// Every enabled rig at startup (simulated ones start running, so a rig always has recent history).
export async function startWeblab(expire: (rigId: string) => void) {
  onExpire = expire;
  listenBus();
  const all = await ownerDb.select().from(rigs); // all orgs: this process runs every org's rigs
  for (const rig of all) load(rig);
}

// After a rig is created/edited (or its parameters change): pick the new row up -- here and on
// every other replica.
export async function reloadRig(rigId: string) {
  await reloadLocal(rigId);
  busPublish(`weblab.${rigId}.reload`, { from: REPLICA_ID });
}

async function reloadLocal(rigId: string) {
  const [rig] = await ownerDb.select().from(rigs).where(eq(rigs.id, rigId));
  if (!rig) {
    const r = runtimes.get(rigId);
    if (r?.expiry) clearTimeout(r.expiry);
    r?.sub?.unsubscribe();
    runtimes.delete(rigId);
    return;
  }
  load(rig);
}

export function setParams(rigId: string, params: Record<string, unknown>) {
  busPublish(`weblab.${rigId}.params`, params);
}

// The current control session ends at `at` (null = none): run the queue when it does. Announced to
// every replica; the one that runs the simulators (the job leader) arms the timer -- advance() is
// transactional, and the weblab-expiry job is the backstop.
export function scheduleExpiry(rigId: string, at: Date | null) {
  busPublish(`weblab.${rigId}.expiry`, { at: at?.toISOString() ?? null });
}

function armExpiry(rigId: string, at: Date | null) {
  const r = runtimes.get(rigId);
  if (!r) return;
  if (r.expiry) clearTimeout(r.expiry);
  r.expiry = null;
  if (!at) return;
  const ms = Math.max(0, at.getTime() - Date.now()) + 50;
  // setTimeout caps at ~24.8 days; sessions are minutes, but a lead could extend a lot.
  r.expiry = setTimeout(() => onExpire?.(rigId), Math.min(ms, 2 ** 31 - 1));
}

export function notifyState(rigId: string) {
  busPublish(`weblab.${rigId}.state`);
}

function emit(rigId: string, e: HubEvent) {
  const r = runtimes.get(rigId);
  if (r) for (const l of r.listeners) l(e);
}

export function history(rigId: string, sinceMs = HISTORY_MS): Frame[] {
  const r = runtimes.get(rigId);
  if (!r) return [];
  const cut = Date.now() - sinceMs;
  return r.history.filter((f) => f.t >= cut);
}

export const lastFrame = (rigId: string) => runtimes.get(rigId)?.last ?? null;

export function subscribe(rigId: string, l: Listener): () => void {
  const r = runtimes.get(rigId);
  if (!r) return () => {};
  r.listeners.add(l);
  announce(rigId);
  l({ type: "watchers", n: watcherCount(rigId) });
  return () => {
    r.listeners.delete(l);
    announce(rigId);
  };
}

// Watchers across replicas: each announces its own count on change and every ANNOUNCE_MS; a count
// not refreshed within STALE_MS (a replica that died) stops counting.
const ANNOUNCE_MS = 10_000;
const STALE_MS = 30_000;
const counts = new Map<string, Map<string, { n: number; at: number }>>();
const announced = new Set<string>();
function announce(rigId: string) {
  const n = runtimes.get(rigId)?.listeners.size ?? 0;
  // Our own count right away (the bus echo arrives a moment later).
  const mine = counts.get(rigId) ?? new Map();
  mine.set(REPLICA_ID, { n, at: Date.now() });
  counts.set(rigId, mine);
  if (n) announced.add(rigId);
  busPublish(`weblab.${rigId}.watchers`, { replica: REPLICA_ID, n });
  if (!n) announced.delete(rigId);
}
setInterval(() => {
  for (const rigId of announced) announce(rigId);
}, ANNOUNCE_MS).unref?.();

export function watcherCount(rigId: string): number {
  const now = Date.now();
  let n = 0;
  for (const c of counts.get(rigId)?.values() ?? []) if (now - c.at < STALE_MS) n += c.n;
  return n;
}

// Everything another replica (or this one -- NATS echoes) said about a rig.
let listening = false;
function listenBus() {
  if (listening) return;
  listening = true;
  busSubscribe("weblab.*.*", (subject, data) => {
    const [, rigId, kind] = subject.split(".");
    if (!rigId) return;
    const r = runtimes.get(rigId);
    switch (kind) {
      case "frame":
        if (r) publishFrame(r, data as Frame);
        break;
      case "params":
        if (r) r.params = { ...r.params, ...(data as Record<string, unknown>) };
        break;
      case "state":
        emit(rigId, { type: "state" });
        break;
      case "expiry":
        if (runsSims()) armExpiry(rigId, (data as { at: string | null })?.at ? new Date((data as { at: string }).at) : null);
        break;
      case "reload":
        if ((data as { from?: string })?.from !== REPLICA_ID) void reloadLocal(rigId).catch((err) => console.error("[weblab] reload failed:", err));
        break;
      case "watchers": {
        const { replica, n } = data as { replica: string; n: number };
        const m = counts.get(rigId) ?? new Map();
        m.set(replica, { n, at: Date.now() });
        counts.set(rigId, m);
        emit(rigId, { type: "watchers", n: watcherCount(rigId) });
        break;
      }
    }
  });
}

// SSE response for one rig: frames + state signals, a comment heartbeat every 15 s (proxies close
// idle streams), cleaned up when the browser goes away.
export function sseResponse(rigId: string, request: Request): Response {
  const enc = new TextEncoder();
  let off = () => {};
  let beat: ReturnType<typeof setInterval> | null = null;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (s: string) => {
        try {
          controller.enqueue(enc.encode(s));
        } catch {
          close();
        }
      };
      const close = () => {
        off();
        if (beat) clearInterval(beat);
        beat = null;
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      };
      send("retry: 3000\n\n");
      off = subscribe(rigId, (e) => send(`data: ${JSON.stringify(e)}\n\n`));
      beat = setInterval(() => send(": hb\n\n"), 15_000);
      request.signal.addEventListener("abort", close);
    },
    cancel() {
      off();
      if (beat) clearInterval(beat);
    },
  });
  return new Response(stream, {
    headers: { "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", connection: "keep-alive", "x-accel-buffering": "no" },
  });
}
