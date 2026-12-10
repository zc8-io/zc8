// Smart Buildings metrics (DECISIONS.md D40): which sensor_types (packages/go-parse record.ST) feed
// each space metric, and how a space rolls its devices -- and a floor/building its children -- up.
// Shared by apps/api (which types to read) and apps/web (labels, colours, aggregation).
//
// Devices today: AM103/AM308 (comfort, air quality, PIR, light), VS121 (people counting), VS370
// (occupancy + light), VS373 (region occupancy), and any energy meter (power/energy) mounted on a
// floor or building. New decoders (WS202/203/301, WS50x/51x, WS523, WS558, AM319) only need their
// sensor_types added here once they exist in record.ST.
export type MetricAgg = "avg" | "sum" | "max" | "min" | "any";

export type BuildingMetric = {
  key: string;
  types: readonly string[]; // first match per device wins
  agg: MetricAgg;
  unit: string;
  digits: number;
  // Colour bands for the floor-plan heatmap: [good up to, warn up to]; above = bad. Absent = no
  // judgement (people, power): shown on a neutral scale.
  bands?: { low?: readonly [number, number]; high?: readonly [number, number] };
};

export const BUILDING_METRICS = [
  { key: "temperature", types: ["air_temp"], agg: "avg", unit: "°C", digits: 1, bands: { low: [20, 18], high: [26, 28] } },
  { key: "humidity", types: ["air_rh"], agg: "avg", unit: "%", digits: 0, bands: { low: [30, 20], high: [60, 70] } },
  { key: "co2", types: ["co2"], agg: "max", unit: "ppm", digits: 0, bands: { high: [800, 1200] } },
  { key: "tvoc", types: ["tvoc_index"], agg: "max", unit: "", digits: 0, bands: { high: [150, 250] } },
  { key: "pm2_5", types: ["pm2_5"], agg: "max", unit: "µg/m³", digits: 0, bands: { high: [15, 35] } },
  { key: "pm10", types: ["pm10"], agg: "max", unit: "µg/m³", digits: 0, bands: { high: [45, 100] } },
  { key: "illuminance", types: ["illuminance"], agg: "avg", unit: "lx", digits: 0 },
  { key: "pressure", types: ["air_press"], agg: "avg", unit: "hPa", digits: 0 },
  { key: "people", types: ["people_count"], agg: "sum", unit: "", digits: 0 },
  {
    key: "occupied",
    types: ["occupancy_status", "pir_status", "region1_occupancy", "region2_occupancy", "region3_occupancy", "region4_occupancy", "region5_occupancy", "region6_occupancy"],
    agg: "any",
    unit: "",
    digits: 0,
  },
  { key: "power", types: ["power_p_total"], agg: "sum", unit: "W", digits: 0 },
  { key: "energy", types: ["energy_a_plus"], agg: "sum", unit: "kWh", digits: 0 },
  { key: "battery", types: ["battery_level"], agg: "min", unit: "%", digits: 0, bands: { low: [30, 15] } },
] as const satisfies readonly BuildingMetric[];

export type BuildingMetricKey = (typeof BUILDING_METRICS)[number]["key"];

export const BUILDING_SENSOR_TYPES: readonly string[] = [...new Set(BUILDING_METRICS.flatMap((m) => m.types))];

// A device's value for one metric from its latest readings (sensor_type -> value).
export function deviceMetric(m: BuildingMetric, values: Record<string, number>): number | undefined {
  if (m.agg === "any") {
    const hits = m.types.filter((t) => values[t] !== undefined);
    return hits.length ? (hits.some((t) => values[t]! > 0) ? 1 : 0) : undefined;
  }
  for (const t of m.types) if (values[t] !== undefined) return values[t];
  return undefined;
}

// Several values (devices of a space, or child spaces) into one.
export function rollup(agg: MetricAgg, xs: number[]): number | undefined {
  if (!xs.length) return undefined;
  switch (agg) {
    case "avg":
      return xs.reduce((a, b) => a + b, 0) / xs.length;
    case "sum":
      return xs.reduce((a, b) => a + b, 0);
    case "max":
      return Math.max(...xs);
    case "min":
      return Math.min(...xs);
    case "any":
      return xs.some((x) => x > 0) ? 1 : 0;
  }
}

// 0 = good, 1 = warn, 2 = bad, null = no judgement.
export function band(m: BuildingMetric, v: number): 0 | 1 | 2 | null {
  if (!m.bands) return null;
  const { low, high } = m.bands;
  if (high && v > high[1]) return 2;
  if (low && v < low[1]) return 2;
  if (high && v > high[0]) return 1;
  if (low && v < low[0]) return 1;
  return 0;
}
