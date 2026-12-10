// Aggregated history for the Energy/Water Centers, read through queryBuckets
// (src/routes/timeseries.ts): InfluxDB returns per-hour / per-15-minute min/max/avg, never raw
// samples, and caches each closed day. A month of every meter went from ~300k rows (minutes of
// queries, past the server's idle timeout) to a few thousand (seconds; milliseconds once cached).
import type { CenterPeriod } from "@zc8/types";
import { addDays } from "@zc8/types";
import { queryBuckets } from "../routes/timeseries";
import { localDayKey, localMidnightUtc, localParts } from "../reports/period";

const HOUR = 3_600_000;
const DAY = 86_400_000;

// A local midnight: buckets and day chunks align to the org's wall-clock days.
export const LOCAL_ORIGIN = localMidnightUtc(2020, 0, 1).getTime();
export const dayStartMs = (key: string) => localMidnightUtc(Number(key.slice(0, 4)), Number(key.slice(5, 7)) - 1, Number(key.slice(8, 10))).getTime();

export function centerPeriod(now = new Date()): CenterPeriod {
  const { y, m } = localParts(now);
  const monthStart = localMidnightUtc(y, m, 1).getTime();
  const nextMonth = localMidnightUtc(y, m + 1, 1).getTime();
  const lastMonthStart = localMidnightUtc(y, m - 1, 1).getTime();
  return {
    today: localDayKey(now.getTime()),
    monthStart: localDayKey(monthStart),
    lastMonthStart: localDayKey(lastMonthStart),
    lastMonthEnd: localDayKey(monthStart - 1),
    elapsed: Math.max(0, Math.min(1, (now.getTime() - monthStart) / (nextMonth - monthStart))),
  };
}

// Increase of a cumulative counter per device and local day, for days from..to (inclusive).
// Same rule as reports' usage(): positive steps between consecutive readings, each counted on the
// later reading's day, resets ignored. From hourly max/min: an hour adds max - previous hour's max
// (the steps ending in it), or max - min when the counter went backwards (reset) in it. The day
// before `from` is read only as the reference for the first hour.
export async function counterByDay(
  orgSlug: string,
  deviceIds: string[],
  sensorType: string,
  from: string,
  to: string,
  now = Date.now(),
  fresh = false,
): Promise<Map<string, Map<string, number>>> {
  const out = new Map<string, Map<string, number>>();
  if (!deviceIds.length) return out;
  const start = dayStartMs(addDays(from, -1));
  const end = Math.min(now, dayStartMs(addDays(to, 1)));
  const firstCounted = dayStartMs(from);
  const rows = await queryBuckets(orgSlug, { deviceIds, sensorTypes: [sensorType], start, end, bucketSec: 3600, originMs: LOCAL_ORIGIN, fresh });
  const byDevice = new Map<string, typeof rows>();
  for (const r of rows) byDevice.set(r.deviceId, [...(byDevice.get(r.deviceId) ?? []), r]);
  for (const [dev, list] of byDevice) out.set(dev, increasesByDay(list, firstCounted));
  return out;
}

// The rule above on one device's hourly buckets (pure; test/centers.test.ts).
export function increasesByDay(buckets: { t: number; min: number; max: number }[], firstCounted: number): Map<string, number> {
  const list = [...buckets].sort((a, b) => a.t - b.t);
  const days = new Map<string, number>();
  for (let i = 0; i < list.length; i++) {
    const cur = list[i]!;
    if (cur.t < firstCounted) continue;
    const prev = i ? list[i - 1]! : null;
    let inc = prev && cur.max >= prev.max ? cur.max - prev.max : cur.max - cur.min;
    if (!(inc > 0)) inc = 0;
    const k = localDayKey(cur.t);
    days.set(k, (days.get(k) ?? 0) + inc);
  }
  return days;
}

// Average per fixed interval (e.g. 900 s = the utility's 15-minute demand window), per device.
export async function intervalAverages(orgSlug: string, deviceIds: string[], sensorType: string, start: number, end: number, bucketSec: number, fresh = false) {
  const out = new Map<string, Map<number, number>>();
  const rows = await queryBuckets(orgSlug, { deviceIds, sensorTypes: [sensorType], start, end, bucketSec, originMs: LOCAL_ORIGIN, fresh });
  for (const r of rows) {
    const m = out.get(r.deviceId) ?? new Map<number, number>();
    m.set(r.t, r.avg);
    out.set(r.deviceId, m);
  }
  return out;
}

// Closed days only: a range is clipped to yesterday (today belongs to the live part).
export function clipClosed(from: string, to: string, today: string): [string, string] | null {
  const last = to < today ? to : addDays(today, -1);
  return from <= last ? [from, last] : null;
}

// Single-flight + short memo for the per-filter computations: parallel card requests (live, days,
// months) and several viewers share one computation instead of each starting their own.
const inflight = new Map<string, { at: number; ttl: number; p: Promise<unknown> }>();
export function shared<T>(key: string, ttlMs: number, fn: () => Promise<T>): Promise<T> {
  const hit = inflight.get(key);
  if (hit && Date.now() - hit.at < hit.ttl) return hit.p as Promise<T>;
  const p = fn().catch((e) => {
    inflight.delete(key);
    throw e;
  });
  inflight.set(key, { at: Date.now(), ttl: ttlMs, p });
  if (inflight.size > 500) for (const [k, v] of inflight) if (Date.now() - v.at > v.ttl) inflight.delete(k);
  return p;
}
export const forgetShared = (prefix: string) => {
  for (const k of inflight.keys()) if (k.startsWith(prefix)) inflight.delete(k);
};
export { DAY, HOUR };
