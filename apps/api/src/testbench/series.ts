// Test run data (DECISIONS.md D38): one channel of one bench device over a run's window, reduced
// server-side to ~N buckets of min/mean/max (date_bin), so a 600-hour run draws from a few hundred
// points instead of billions of samples. Typed TIMESTAMP literals (they prune InfluxDB 3's Parquet
// files; string literals don't) and one query per day of the window (the 432-file query limit).
//
// Where: role "bench" -> sensor_data, read where the device's output service writes it (read
// routing) else the org default; role "can" -> the CAN telemetry table the Race app reads (D26).
// When the bench agent's per-second summaries exist (bench_1s, planned) long windows will read
// those instead of raw samples.
import { config } from "../config";
import { querySql } from "../influxdb";
import { readTargetForOrg, routeDevices } from "../transport/influx-read";

export type Bucket = { t: number; min: number; mean: number; max: number; n: number };
const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString().replace("T", " ").replace("Z", "");
const ident = /^[a-z0-9_]{1,64}$/;

async function where(orgSlug: string, deviceId: string, role: "bench" | "can") {
  if (role === "can") {
    const tg = (await readTargetForOrg(orgSlug)) ?? config.influxdb.orgs[orgSlug];
    return tg ? { target: tg, database: process.env.RACE_INFLUX_DATABASE ?? "zc2x", table: "telemetry" } : null;
  }
  const route = (await routeDevices([deviceId])).get(deviceId);
  if (route) return { target: route.target, database: route.target.database ?? "iot_sensors", table: "sensor_data" };
  const tg = await readTargetForOrg(orgSlug);
  if (tg) return { target: tg, database: tg.database ?? "iot_sensors", table: "sensor_data" };
  const legacy = config.influxdb.orgs[orgSlug];
  return legacy ? { target: legacy, database: "iot_sensors", table: "sensor_data" } : null;
}

// The numeric value of a row from whichever value columns this table has (a database only gets the
// columns that were ever written: value_float always, value_int / value_bool only if used).
const colCache = new Map<string, { at: number; cols: Set<string> }>();
async function valueExpr(w: NonNullable<Awaited<ReturnType<typeof where>>>) {
  const key = `${w.target.host}|${w.database}|${w.table}`;
  let hit = colCache.get(key);
  if (!hit || Date.now() - hit.at > 10 * 60_000) {
    const rows = await querySql(`SELECT column_name FROM information_schema.columns WHERE table_name = '${w.table}'`, undefined, w.database, w.target).catch(() => []);
    hit = { at: Date.now(), cols: new Set(rows.map((r) => String(r.column_name))) };
    colCache.set(key, hit);
  }
  const parts = [];
  if (hit.cols.has("value_float")) parts.push("value_float");
  if (hit.cols.has("value_int")) parts.push("CAST(value_int AS DOUBLE)");
  if (hit.cols.has("value_bool")) parts.push("CASE WHEN value_bool THEN 1.0 WHEN NOT value_bool THEN 0.0 END");
  if (hit.cols.has("value") && !parts.length) parts.push("CAST(value AS DOUBLE)");
  return parts.length ? (parts.length === 1 ? parts[0]! : `coalesce(${parts.join(", ")})`) : null;
}

export async function runSeries(orgSlug: string, s: { deviceId: string; role: "bench" | "can"; sensorType: string; from: number; to: number; points: number }): Promise<{ bucketMs: number; buckets: Bucket[] } | { unavailable: string }> {
  if (!ident.test(s.sensorType)) return { unavailable: "invalid channel" };
  const w = await where(orgSlug, s.deviceId, s.role);
  if (!w) return { unavailable: "no InfluxDB read target for this organization" };
  const span = Math.max(1000, s.to - s.from);
  const bucketMs = Math.max(1000, Math.ceil(span / Math.max(10, Math.min(5000, s.points)) / 1000) * 1000);
  const ids = [s.deviceId.toLowerCase(), s.deviceId.replaceAll("-", "").toLowerCase()];
  const value = await valueExpr(w);
  if (!value) return { unavailable: `no data table (${w.database}.${w.table})` };
  const out = new Map<number, Bucket>();
  // Day chunks aligned to the bucket grid, so a bucket never straddles two queries' halves.
  const chunk = Math.max(bucketMs, Math.floor(DAY / bucketMs) * bucketMs);
  const origin = Math.floor(s.from / bucketMs) * bucketMs;
  for (let a = origin; a < s.to; a += chunk) {
    const b = Math.min(s.to, a + chunk);
    const sql = `SELECT CAST(CAST(date_bin(INTERVAL '${bucketMs / 1000} seconds', time, TIMESTAMP '${iso(origin)}') AS BIGINT) / 1000000 AS VARCHAR) AS t,
        min(${value}) AS mn, avg(${value}) AS av, max(${value}) AS mx, count(*) AS n
      FROM ${w.table}
      WHERE time >= TIMESTAMP '${iso(Math.max(a, s.from))}' AND time < TIMESTAMP '${iso(b)}'
        AND sensor_type = '${s.sensorType}' AND device_id IN ('${ids[0]}', '${ids[1]}')
      GROUP BY 1 ORDER BY 1`;
    let rows;
    try {
      rows = await querySql(sql, undefined, w.database, w.target);
    } catch (err) {
      const msg = (err as Error).message;
      if (/not found/i.test(msg)) return { unavailable: `no data table (${w.database}.${w.table})` };
      throw err;
    }
    for (const r of rows) {
      const t = Number(r.t);
      const prev = out.get(t);
      const cur = { t, min: Number(r.mn), mean: Number(r.av), max: Number(r.mx), n: Number(r.n) };
      out.set(t, prev ? { t, min: Math.min(prev.min, cur.min), max: Math.max(prev.max, cur.max), n: prev.n + cur.n, mean: (prev.mean * prev.n + cur.mean * cur.n) / (prev.n + cur.n) } : cur);
    }
  }
  return { bucketMs, buckets: [...out.values()].filter((b) => Number.isFinite(b.mean)).sort((x, y) => x.t - y.t) };
}

// Channels a CAN monitor logged in a window (sensor types present), for the run's channel picker.
export async function canChannels(orgSlug: string, deviceId: string, from: number, to: number): Promise<string[]> {
  const w = await where(orgSlug, deviceId, "can");
  if (!w) return [];
  const ids = [deviceId.toLowerCase(), deviceId.replaceAll("-", "").toLowerCase()];
  // The first day of the run is enough to name the channels (a CAN map rarely changes mid-run).
  const end = Math.min(to, from + DAY);
  try {
    const rows = await querySql(
      `SELECT DISTINCT sensor_type FROM ${w.table} WHERE time >= TIMESTAMP '${iso(from)}' AND time < TIMESTAMP '${iso(end)}' AND device_id IN ('${ids[0]}', '${ids[1]}')`,
      undefined,
      w.database,
      w.target,
    );
    return rows.map((r) => String(r.sensor_type)).sort();
  } catch {
    return [];
  }
}
