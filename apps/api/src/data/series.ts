// Read stored sensor history in-process (the same query GET /api/timeseries/... runs), for reports
// and alerts. Callers must already have established the requester may read this org.
import { subjectToken } from "@zc8/types";
import { querySeries } from "../routes/timeseries";
import { influxReads } from "../lib/metrics";

export type Point = { t: number; v: number };
export type Series = { sensorId?: string; deviceId?: string; sensorType: string; points: Point[] };

export async function readSeries(
  orgSlug: string,
  filter: { sensorId?: string[]; deviceId?: string[]; sensorType?: string[] },
  start: Date,
  end: Date,
  limit = 100_000,
): Promise<Series[]> {
  const set: { status?: number | string } = {};
  const query: Record<string, string> = {
    startTime: start.toISOString(),
    endTime: end.toISOString(),
    limit: String(limit),
    fields: "deviceId,assetId",
  };
  if (filter.sensorId?.length) query.sensorId = filter.sensorId.join(",");
  // InfluxDB's device_id tag is the registry UUID (MQTT pipeline) or its 32-hex NATS subject token
  // (NATS pipeline, apps/docs/src/content/docs/engineering/nats-design.md): match either.
  if (filter.deviceId?.length) query.deviceId = [...new Set(filter.deviceId.flatMap((d) => [d, subjectToken(d)]))].join(",");
  if (filter.sensorType?.length) query.sensorType = filter.sensorType.join(",");
  const t0 = performance.now();
  const body = await querySeries({ org: orgSlug, domain: "iot", resource: "sensors" }, query, set);
  influxReads.observe({ result: Number(set.status ?? 200) >= 400 ? "error" : "ok" }, (performance.now() - t0) / 1000);
  const status = Number(set.status ?? 200);
  if (status >= 400 || !Array.isArray(body)) {
    throw new Error((body as { error?: string } | null)?.error ?? `series query failed (${status})`);
  }
  return (body as { sensor_id?: string; device_id?: string; sensor_type: string; series: [string | number, number | boolean | null][] }[]).map((r) => ({
    sensorId: r.sensor_id,
    deviceId: r.device_id,
    sensorType: r.sensor_type,
    points: r.series
      .filter(([, v]) => v !== null && v !== undefined)
      .map(([ns, v]) => ({ t: Math.floor(Number(ns) / 1e6), v: typeof v === "boolean" ? Number(v) : Number(v) }))
      .filter((p) => Number.isFinite(p.t) && Number.isFinite(p.v))
      .sort((a, b) => a.t - b.t),
  }));
}

// History of specific registry sensors: one query per device covering all its requested sensor
// types (the timeseries API walks the range one day at a time, so a query per sensor multiplied
// that walk by the device's sensor count -- 37 x 92 day-queries for a 3-month energy meter).
// Queries by (device, sensor_type), not sensor_id: the pipeline only started writing the
// sensor_id/asset_id tags in Sept 2026, so a sensor_id query silently drops every older point of a
// range that spans the change. Untagged points belong to the sensor; tagged ones must match.
const PAGE = 100_000; // the timeseries API's MAX_LIMIT
const MAX_PAGES = 20; // per sensor type in the query
export async function readSensors(
  orgSlug: string,
  sensors: { sensorId: string; deviceId: string; sensorType: string }[],
  start: Date,
  end: Date,
  // Sensors whose history couldn't be read (sensorId -> error): without it a failed query looks
  // exactly like a sensor with no readings.
  failed?: Map<string, string>,
): Promise<Map<string, Point[]>> {
  const out = new Map<string, Point[]>();
  const byDevice = new Map<string, typeof sensors>();
  for (const s of sensors) byDevice.set(s.deviceId, [...(byDevice.get(s.deviceId) ?? []), s]);
  const queue = [...byDevice];
  const worker = async () => {
    for (let job = queue.shift(); job; job = queue.shift()) {
      const [deviceId, list] = job;
      const types = [...new Set(list.map((s) => s.sensorType))];
      // Rows come newest first and stop at PAGE (one limit across every series): a page that fills
      // up means older rows were cut, so read again up to the oldest one seen (inclusive;
      // duplicates collapse by timestamp).
      const byT = new Map(list.map((s) => [s.sensorId, new Map<number, Point>()]));
      let to = end;
      for (let page = 0; page < MAX_PAGES * types.length; page++) {
        let all: Series[];
        try {
          all = await readSeries(orgSlug, { deviceId: [deviceId], sensorType: types }, start, to, PAGE);
        } catch (e) {
          for (const s of list) failed?.set(s.sensorId, e instanceof Error ? e.message : String(e));
          break;
        }
        for (const s of list) {
          const into = byT.get(s.sensorId)!;
          for (const x of all) if (x.sensorType === s.sensorType && (!x.sensorId || x.sensorId === s.sensorId)) for (const p of x.points) into.set(p.t, p);
        }
        const rows = all.reduce((a, x) => a + x.points.length, 0);
        const oldest = all.reduce((m, x) => (x.points.length ? Math.min(m, x.points[0]!.t) : m), Infinity); // points are sorted
        if (rows < PAGE * 0.98 || !Number.isFinite(oldest) || oldest <= start.getTime() || oldest >= to.getTime()) break;
        to = new Date(oldest);
      }
      for (const s of list) out.set(s.sensorId, [...byT.get(s.sensorId)!.values()].sort((a, b) => a.t - b.t));
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
  return out;
}
