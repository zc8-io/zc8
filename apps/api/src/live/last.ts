// The newest reading of each (device, sensor type), from the API's own memory: a mirror of NATS KV
// LAST (the parser merges every decoded message into it, per sensor type -- packages/go-proto
// last.go). Only the devices the API has been asked about are watched; the first ask for a device
// reads its key directly, after that the watch keeps it current, so a live card is a memory read.
//
// Devices that aren't on NATS yet (the legacy MQTT path, DECISIONS.md D5) or whose LAST entry is
// older than the caller's window come back in `missing`: energy/overview.ts latestValues reads
// those from InfluxDB, as before. No NATS configured (NATS_URL/NATS_API_CREDS) -> everything missing.
import { KvWatchInclude, type KV } from "@nats-io/kv";
import { eq } from "drizzle-orm";
import { subjectToken } from "@zc8/types";
import { ownerDb } from "../db/client";
import { organization } from "../db/auth/schema";
import { kvBucket, natsAvailable } from "../lib/nats";
import { shared } from "../data/aggregates";

type Rec = { sensor_type: string; value_float?: number | null; value_int?: number | null; value_bool?: boolean | null };
export type LastState = { timestamp: string; records: Rec[]; times?: Record<string, string> };
export type Latest = Map<string, Map<string, { v: number; t: number }>>;

const mirror = new Map<string, LastState>(); // "{org}.{device}" (32-hex tokens)
const wanted = new Set<string>();
const MAX_WATCHED = 5000;
let stopWatch: (() => void) | null = null;
let rewatchTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleRewatch(delayMs = 500) {
  if (rewatchTimer) return;
  rewatchTimer = setTimeout(() => {
    rewatchTimer = null;
    void watch();
  }, delayMs);
}

// One watch over every wanted key (a consumer with that many subject filters); restarted when keys
// are added. Updates only: the current values were read directly when each key was first wanted.
async function watch() {
  stopWatch?.();
  stopWatch = null;
  if (!wanted.size) return;
  try {
    const kv = await kvBucket("LAST");
    const iter = await kv.watch({ key: [...wanted], include: KvWatchInclude.UpdatesOnly });
    stopWatch = () => iter.stop();
    void (async () => {
      try {
        for await (const e of iter) {
          if (e.operation === "DEL" || e.operation === "PURGE") mirror.delete(e.key);
          else mirror.set(e.key, e.json<LastState>());
        }
      } catch (err) {
        console.warn("[live] LAST watch ended:", (err as Error).message);
        stopWatch = null;
        scheduleRewatch(30_000);
      }
    })();
  } catch (err) {
    console.warn("[live] LAST watch failed, retrying in 30 s:", (err as Error).message);
    scheduleRewatch(30_000);
  }
}

async function readDirect(kv: KV, keys: string[]) {
  await Promise.all(
    keys.map(async (k) => {
      const e = await kv.get(k).catch(() => null);
      if (e && e.operation === "PUT" && e.length) mirror.set(k, e.json<LastState>());
    }),
  );
}

// Slug -> organization id (KV keys use the id). Deliberate cross-org read of one public column.
const orgIdOf = (slug: string) =>
  shared(`org-id|${slug}`, 10 * 60_000, async () => (await ownerDb.select({ id: organization.id }).from(organization).where(eq(organization.slug, slug)))[0]?.id ?? null);

const valueOf = (r: Rec) => (typeof r.value_float === "number" ? r.value_float : typeof r.value_int === "number" ? r.value_int : typeof r.value_bool === "boolean" ? Number(r.value_bool) : null);

// State -> the latestValues shape, for the asked types (t = that type's own reading time).
export function fromState(state: LastState, types: Set<string>): Map<string, { v: number; t: number }> {
  const out = new Map<string, { v: number; t: number }>();
  const at = Date.parse(state.timestamp);
  for (const r of state.records ?? []) {
    if (!types.has(r.sensor_type)) continue;
    const v = valueOf(r);
    const t = state.times?.[r.sensor_type] ? Date.parse(state.times[r.sensor_type]!) : at;
    if (v !== null && Number.isFinite(t)) out.set(r.sensor_type, { v, t });
  }
  return out;
}

// found: devices whose LAST entry is newer than now - windowMs (their asked types); missing: the rest.
export async function lastFromNats(orgSlug: string, deviceIds: string[], types: string[], now: Date, windowMs: number): Promise<{ found: Latest; missing: string[] }> {
  const found: Latest = new Map();
  if (!natsAvailable() || !deviceIds.length) return { found, missing: deviceIds };
  try {
    const orgId = await orgIdOf(orgSlug);
    if (!orgId) return { found, missing: deviceIds };
    const org = subjectToken(orgId);
    const keyOf = (d: string) => `${org}.${subjectToken(d)}`;
    const fresh = deviceIds.map(keyOf).filter((k) => !wanted.has(k));
    if (fresh.length && wanted.size + fresh.length <= MAX_WATCHED) {
      await readDirect(await kvBucket("LAST"), fresh);
      for (const k of fresh) wanted.add(k);
      scheduleRewatch();
    }
    const typeSet = new Set(types);
    const missing: string[] = [];
    for (const d of deviceIds) {
      const state = mirror.get(keyOf(d));
      if (!state || now.getTime() - Date.parse(state.timestamp) > windowMs) {
        missing.push(d);
        continue;
      }
      const m = fromState(state, typeSet);
      if (m.size) found.set(d, m);
      else missing.push(d);
    }
    return { found, missing };
  } catch (err) {
    console.warn("[live] NATS LAST unavailable, reading InfluxDB:", (err as Error).message);
    return { found: new Map(), missing: deviceIds };
  }
}

// When each device last reported through NATS (its LAST entry's time), for the SRE app (D56).
// null = NATS not configured here, so "no reading" can't be told apart from "not on NATS".
export async function lastSeenOf(orgSlug: string, deviceIds: string[]): Promise<Map<string, number> | null> {
  if (!natsAvailable()) return null;
  const out = new Map<string, number>();
  if (!deviceIds.length) return out;
  try {
    const orgId = await orgIdOf(orgSlug);
    if (!orgId) return out;
    const org = subjectToken(orgId);
    const keyOf = (d: string) => `${org}.${subjectToken(d)}`;
    const fresh = deviceIds.map(keyOf).filter((k) => !wanted.has(k));
    if (fresh.length && wanted.size + fresh.length <= MAX_WATCHED) {
      await readDirect(await kvBucket("LAST"), fresh);
      for (const k of fresh) wanted.add(k);
      scheduleRewatch();
    }
    for (const d of deviceIds) {
      const s = mirror.get(keyOf(d));
      const at = s ? Date.parse(s.timestamp) : NaN;
      if (Number.isFinite(at)) out.set(d, at);
    }
    return out;
  } catch {
    return null;
  }
}

// Every device's whole LAST entry (all its sensor types, each with its own time), for the Devices
// app's last-activity and last-value columns. null = NATS not configured here.
export async function lastStatesOf(orgSlug: string, deviceIds: string[]): Promise<Map<string, { t: number; values: Map<string, { v: number; t: number }> }> | null> {
  if (!natsAvailable()) return null;
  const out = new Map<string, { t: number; values: Map<string, { v: number; t: number }> }>();
  if (!deviceIds.length) return out;
  try {
    const orgId = await orgIdOf(orgSlug);
    if (!orgId) return out;
    const org = subjectToken(orgId);
    const keyOf = (d: string) => `${org}.${subjectToken(d)}`;
    const fresh = deviceIds.map(keyOf).filter((k) => !wanted.has(k));
    if (fresh.length && wanted.size + fresh.length <= MAX_WATCHED) {
      await readDirect(await kvBucket("LAST"), fresh);
      for (const k of fresh) wanted.add(k);
      scheduleRewatch();
    }
    for (const d of deviceIds) {
      const s = mirror.get(keyOf(d));
      const at = s ? Date.parse(s.timestamp) : NaN;
      if (!s || !Number.isFinite(at)) continue;
      out.set(d, { t: at, values: fromState(s, new Set((s.records ?? []).map((r) => r.sensor_type))) });
    }
    return out;
  } catch {
    return null;
  }
}
