// IoT timeseries client for the /maps proxy routes (src/routes/maps.ts) — ported from
// the earlier standalone web app's apps/web/lib/iot-api.ts. This now runs inside the same process as the
// timeseries API it calls (src/routes/timeseries.ts); left as an HTTP self-call rather than
// querying InfluxDB3 directly, same as src/safety/db.ts's sibling IOT_API_URL situation — calling
// internally instead is a follow-up, not done here.
import { METRICS } from "@zc8/assets/metrics";
import { QUERY, type Asset, type AssetTimeseries, type SensorSeries } from "@zc8/assets/types";

// Deliberately its own env var: IOT_API_URL is already used elsewhere in this codebase with a
// different meaning, and reusing it here would break this URL.
// "{org}" is replaced with the asset's org slug (maps is per-tenant now -- DECISIONS.md D15); a
// value without it (the old ".../v0.4/imt/iot/sensors") still works, pinned to that org.
const BASE_URL = process.env.IOT_TIMESERIES_URL ?? "https://iot.example.com/api/timeseries/v0.4/{org}/iot/sensors";
const baseFor = (org: string) => BASE_URL.replaceAll("{org}", encodeURIComponent(org));

interface RawSeries {
  sensor_id?: string;
  sensor_type: string;
  /** [epoch in ns (string), value] — the API returns newest to oldest */
  series: [string, number | boolean][];
}

const metricOrder = (type: string) => {
  const i = Object.keys(METRICS).indexOf(type);
  return i === -1 ? 99 : i;
};

// The timeseries API requires auth (src/access/guard.ts); this server-to-server call has no user
// session, so it presents the platform service token (plaintext here, SHA-256 on the API side).
function serviceAuth(): Record<string, string> {
  const token = process.env.IOT_TIMESERIES_TOKEN;
  return token ? { Authorization: `Bearer ${token}` } : {};
}

function buildUrl(org: string, filter: Record<string, string>) {
  const url = new URL(baseFor(org));
  for (const [k, v] of Object.entries(filter)) url.searchParams.set(k, v);
  url.searchParams.set("interval", String(QUERY.intervalMinutes));
  url.searchParams.set("limit", String(QUERY.limit));
  return url;
}

// "Last month" = 30 days, in minutes (the unit the IoT API's interval uses).
const EXPORT_INTERVAL_MINUTES = 30 * 24 * 60;
// Without an explicit limit the API applies its own default (much smaller than 30 days of
// readings); 10000 guarantees the 30-day window isn't cut short.
const EXPORT_LIMIT = 10_000;

/** Raw CSV of an asset's last month of readings, straight from the IoT API. */
export async function fetchAssetExportCsv(asset: Asset, org: string): Promise<string> {
  const url = new URL(`${baseFor(org)}/export`);
  url.searchParams.set("format", "csv");
  url.searchParams.set("assetId", asset.id);
  url.searchParams.set("interval", String(EXPORT_INTERVAL_MINUTES));
  url.searchParams.set("limit", String(EXPORT_LIMIT));

  const res = await fetch(url, { signal: AbortSignal.timeout(30_000), headers: serviceAuth() });
  if (!res.ok) throw new Error(`IoT API (export) responded ${res.status}`);
  return res.text();
}

async function query(url: URL): Promise<RawSeries[]> {
  const res = await fetch(url, { signal: AbortSignal.timeout(20_000), headers: serviceAuth() });
  if (!res.ok) throw new Error(`IoT API responded ${res.status}`);
  return (await res.json()) as RawSeries[];
}

/**
 * Equivalent to filling in assetId + interval (300) + limit (1000) in the Query Builder.
 * Some devices don't have an asset_id recorded in the registry yet: if the assetId query comes
 * back empty or fails, falls back to the asset's own list of sensor_ids.
 */
export async function fetchAssetTimeseries(asset: Asset, org: string): Promise<AssetTimeseries> {
  const requests: string[] = [];
  let via: AssetTimeseries["via"] = "assetId";
  let raw: RawSeries[] = [];

  const byAsset = buildUrl(org, { assetId: asset.id });
  requests.push(byAsset.toString());
  try {
    raw = await query(byAsset);
  } catch (err) {
    console.warn(`[timeseries] assetId lookup failed for ${asset.name}:`, err);
  }

  if (raw.length === 0 && asset.sensors.length > 0) {
    via = "sensorId";
    const bySensors = buildUrl(org, { sensorId: asset.sensors.map((s) => s.id).join(",") });
    requests.push(bySensors.toString());
    raw = await query(bySensors);
  }

  let total = 0;
  const series: SensorSeries[] = raw
    .map((r) => {
      const points = (r.series ?? [])
        .map(([ns, value]) => ({
          t: Math.floor(Number(ns) / 1e6),
          v: typeof value === "boolean" ? Number(value) : value,
        }))
        .sort((a, b) => a.t - b.t);
      total += points.length;
      return {
        sensorId: r.sensor_id ?? `${asset.id}:${r.sensor_type}`,
        sensorType: r.sensor_type,
        points,
      };
    })
    .sort((a, b) => metricOrder(a.sensorType) - metricOrder(b.sensorType));

  return {
    assetId: asset.id,
    via,
    requests,
    fetchedAt: Date.now(),
    truncated: total >= QUERY.limit,
    series,
  };
}
