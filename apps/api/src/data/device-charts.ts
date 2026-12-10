// The "Charts" tab of the Energy and Water Centers: every reading of the app's devices as time
// series, in charts an admin arranges (drag a sensor type from one chart to another; layout saved
// in the app's org_apps.config `charts`). Two calls:
//   catalog  which devices the caller sees and which sensor types each has (cheap, registry only)
//   data     bucketed avg/min/max of some (device, sensor type) pairs over a window -- each chart
//            asks for its own pairs as it scrolls into view, so a long dashboard never loads at once.
// Callers pass only devices the caller's app view already allows (src/access/app-view.ts, D43).
import { and, eq, inArray } from "drizzle-orm";
import { db } from "../db/client";
import { sensors, sensorTypes } from "../db/schema";
import { queryBuckets } from "../routes/timeseries";
import { LOCAL_ORIGIN } from "./aggregates";

export type ChartDevice = { deviceId: string; label: string };

// A saved arrangement: charts in order, each a list of (device, sensor type) series.
export type ChartLayout = { id: string; title?: string; items: { d: string; s: string }[] }[];

export async function chartCatalog(orgId: string, devices: ChartDevice[]) {
  const ids = [...new Set(devices.map((d) => d.deviceId))];
  if (!ids.length) return { devices: [], sensors: [] };
  const rows = await db
    .select({ deviceId: sensors.device_id, sensorType: sensors.sensor_type, unit: sensorTypes.unit })
    .from(sensors)
    .leftJoin(sensorTypes, eq(sensorTypes.code, sensors.sensor_type))
    .where(and(eq(sensors.organization_id, orgId), inArray(sensors.device_id, ids), eq(sensors.allow, true)));
  const seen = new Set<string>();
  const list = rows
    .filter((r) => r.deviceId && !seen.has(`${r.deviceId}|${r.sensorType}`) && seen.add(`${r.deviceId}|${r.sensorType}`))
    .map((r) => ({ deviceId: r.deviceId!, sensorType: r.sensorType, unit: r.unit ?? null }))
    .sort((a, b) => a.sensorType.localeCompare(b.sensorType));
  const uniq = new Map(devices.map((d) => [d.deviceId, d]));
  return { devices: [...uniq.values()], sensors: list };
}

const BUCKETS = [60, 120, 300, 600, 900, 1800, 3600, 7200, 21_600, 86_400];
export const MAX_ITEMS = 40;
export const MAX_SPAN = 35 * 86_400_000;

// "deviceId:sensorType,..." -> pairs (malformed entries dropped).
export function parseItems(s: string | undefined) {
  const out: { d: string; s: string }[] = [];
  for (const part of (s ?? "").split(",")) {
    const m = /^([0-9a-f-]{36}):([a-z0-9_]{1,64})$/i.exec(part.trim());
    if (m) out.push({ d: m[1]!.toLowerCase(), s: m[2]! });
  }
  return out.slice(0, MAX_ITEMS);
}

// Bucketed series of the requested pairs (only those whose device is in `allowed`).
export async function chartData(orgSlug: string, allowed: Set<string>, items: { d: string; s: string }[], from: number, to: number, points: number) {
  const end = Math.min(to, Date.now());
  const bucketSec = BUCKETS.find((b) => (end - from) / (b * 1000) <= points) ?? 86_400;
  const wanted = items.filter((i) => allowed.has(i.d));
  if (!wanted.length || end <= from) return { bucketSec, series: [] };
  const want = new Set(wanted.map((i) => `${i.d}|${i.s}`));
  const rows = await queryBuckets(orgSlug, {
    deviceIds: [...new Set(wanted.map((i) => i.d))],
    sensorTypes: [...new Set(wanted.map((i) => i.s))],
    start: from,
    end,
    bucketSec,
    originMs: LOCAL_ORIGIN,
  });
  const by = new Map<string, [number, number, number, number][]>();
  for (const r of rows) {
    // queryBuckets reports the dashed registry id whichever form InfluxDB holds.
    const k = `${r.deviceId.toLowerCase()}|${r.sensorType}`;
    if (!want.has(k)) continue;
    const list = by.get(k) ?? [];
    list.push([r.t, r.avg, r.min, r.max]);
    by.set(k, list);
  }
  return {
    bucketSec,
    series: [...by].map(([k, pts]) => {
      const [d, s] = k.split("|") as [string, string];
      return { d, s, points: pts.sort((a, b) => a[0] - b[0]) };
    }),
  };
}
