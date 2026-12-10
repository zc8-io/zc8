// Points for a set of an org's sensors over the last N minutes -- the data behind dashboard series
// widgets, for displays (src/routes/displays.ts) and public share links (src/routes/shares.ts).
// Reads through the org's input.influxdb3 service (infra.json fallback), always tenant-filtered by
// the `org` tag except for LEGACY_DATA_ORG (whose history predates it), and tolerant of columns a
// database has never seen. Callers decide *which* sensors are allowed; this only fetches.
import { subjectToken } from "@zc8/types";
import { columnExists, querySql } from "../influxdb";
import { readTargetForOrg } from "../transport/influx-read";
import { config } from "../config";
import { legacyDataOrg } from "../access/guard";

export type SeriesPoint = { t: number; sensor_id: string; sensor_type: string; v: number | null };

export async function querySensorSeries(orgSlug: string, orgId: string, sensorIds: string[], minutes: number): Promise<SeriesPoint[]> {
  if (!sensorIds.length) return [];
  const target = (await readTargetForOrg(orgSlug)) ?? config.influxdb.orgs[orgSlug];
  if (!target) return [];
  const database: string = (target as { database?: string | null }).database || "iot_sensors";
  const has = async (c: string) => columnExists(database, "sensor_data", c, target);
  if (!(await has("sensor_id"))) return []; // no point in this database was ever written with sensor_id
  const [hasFloat, hasInt, hasOrg] = await Promise.all([has("value_float"), has("value_int"), has("org")]);
  const tenant = orgSlug !== legacyDataOrg();
  if (tenant && !hasOrg) return [];
  const params: Record<string, string> = Object.fromEntries(sensorIds.map((s, i) => [`s${i}`, s]));
  if (tenant) params.org = subjectToken(orgId);
  const rows = await querySql(
    `select cast(cast(time as bigint) as varchar) as time, sensor_id, sensor_type,
        ${hasFloat ? "value_float" : "null as value_float"}, ${hasInt ? "value_int" : "null as value_int"}
     from sensor_data
     where sensor_id in (${sensorIds.map((_, i) => `$s${i}`).join(", ")})
       ${tenant ? `and "org" = $org` : ""}
       and time >= now() - interval '${Math.round(minutes)} minutes'
     order by time asc limit 20000`,
    params,
    database,
    target,
  );
  return rows.map((r) => ({
    t: Math.floor(Number(r.time) / 1e6),
    sensor_id: String(r.sensor_id),
    sensor_type: String(r.sensor_type),
    v: r.value_float !== null && r.value_float !== undefined ? Number(r.value_float) : r.value_int === null || r.value_int === undefined ? null : Number(r.value_int),
  }));
}
