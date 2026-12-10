import { queryOptions } from "@tanstack/react-query";
import { API_URL, apiFetch } from "./api";
import { withTeam } from "./team-search";

// The Charts tab of the Energy and Water Centers (components/charts/ChartsBoard.tsx; API:
// apps/api/src/data/device-charts.ts). A layout is charts in order, each a list of
// (device, sensor type) series; saved per org in the app's settings (`charts`).

export type ChartsApp = "energy" | "water";
export type ChartItem = { d: string; s: string };
export type ChartDef = { id: string; title?: string; items: ChartItem[] };
export type ChartLayout = ChartDef[];
export type ChartCatalog = {
  devices: { deviceId: string; label: string }[];
  sensors: { deviceId: string; sensorType: string; unit: string | null }[];
};
export type ChartSeries = { d: string; s: string; points: [number, number, number, number][] }; // t, avg, min, max

async function json<T>(res: Response): Promise<T> {
  if (!res.ok) throw new Error(((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? `${res.status}`);
  return res.json() as Promise<T>;
}

export const chartCatalogQuery = (app: ChartsApp, org: string, team?: string) =>
  queryOptions({
    queryKey: [app, org, "charts", "catalog", team ?? ""],
    queryFn: async () => json<ChartCatalog>(await apiFetch(withTeam(`${API_URL}/api/orgs/${org}/${app}/charts`, team))),
    staleTime: 5 * 60_000,
  });

export const chartDataQuery = (app: ChartsApp, org: string, team: string | undefined, items: ChartItem[], from: number, to: number, enabled: boolean) =>
  queryOptions({
    queryKey: [app, org, "charts", "data", team ?? "", items.map((i) => `${i.d}:${i.s}`).join(","), from, to],
    queryFn: async () => {
      const q = new URLSearchParams({ from: String(Math.floor(from)), to: String(Math.ceil(to)), items: items.map((i) => `${i.d}:${i.s}`).join(","), points: "600" });
      return json<{ bucketSec: number; series: ChartSeries[] }>(await apiFetch(withTeam(`${API_URL}/api/orgs/${org}/${app}/charts/data?${q}`, team)));
    },
    enabled: enabled && items.length > 0,
    staleTime: 55_000,
    placeholderData: (prev) => prev,
  });

// Sensor types that belong on one chart by default: the phases, averages and totals of one
// quantity (voltage_u1..u31 + voltage_u_ll_avg -> voltage_u; current_i1..in -> current_i;
// energy_a_plus/minus -> energy_a).
export function familyOf(sensorType: string) {
  return sensorType
    .replace(/_(ll_avg|avg|total|plus|minus)$/, "")
    .replace(/_in$/, "_i")
    .replace(/(?<=[a-z])\d+$/, "");
}

let seq = 0;
export const newChartId = () => `c-${Date.now().toString(36)}-${(seq++).toString(36)}`;

// One chart per device (= its asset), all its readings together; filters pick what to compare.
export function defaultLayout(cat: ChartCatalog): ChartLayout {
  return [...cat.devices]
    .sort((a, b) => a.label.localeCompare(b.label))
    .map((dev) => ({
      id: `d-${dev.deviceId}`,
      title: dev.label,
      items: cat.sensors
        .filter((x) => x.deviceId === dev.deviceId)
        .sort((a, b) => familyOf(a.sensorType).localeCompare(familyOf(b.sensorType)) || a.sensorType.localeCompare(b.sensorType))
        .slice(0, 40)
        .map((s) => ({ d: dev.deviceId, s: s.sensorType })),
    }))
    .filter((c) => c.items.length > 0);
}

// ------------------------------------------------------------------ colors
// Every sensor_type has one color on every chart, so the same reading reads the same everywhere
// (current_i_avg is always orange). A quantity has one hue; its phases/averages/totals shades of it.
// Unknown types get a stable hue from their name.
const FAMILY_HUE: Record<string, number> = {
  current_i: 55, // orange
  voltage_u: 255, // blue
  power_p: 145, // green
  power_q: 300, // purple
  power_s: 195, // teal
  power_factor: 340, // pink
  frequency: 95, // yellow
  energy_a: 25, // red
  energy_q: 280,
  energy_s: 215,
  air_temp: 15,
  air_rh: 230,
  illuminance: 85,
  battery_voltage: 165,
  board_voltage: 120,
  battery_level: 165,
  motion_count: 0,
  water_level: 220,
  pulse_count: 240,
  horimetre: 60,
  error_code: 10,
};
// The phases etc. of one quantity: [lightness, chroma, hue shift].
const VARIANT: Record<string, [number, number, number]> = {
  base: [0.7, 0.18, 0],
  "1": [0.55, 0.16, -12],
  "2": [0.78, 0.15, 10],
  "3": [0.62, 0.11, 25],
  n: [0.45, 0.08, 0],
  "12": [0.5, 0.14, -25],
  "23": [0.82, 0.12, 30],
  "31": [0.6, 0.09, 40],
  minus: [0.5, 0.12, 15],
};
function variantOf(t: string) {
  if (/_in$/.test(t)) return "n";
  if (/_minus$/.test(t)) return "minus";
  const m = /[a-z](12|23|31|1|2|3)$/.exec(t);
  return m ? m[1]! : "base";
}
const colorCache = new Map<string, string>();
export function sensorColor(sensorType: string): string {
  const hit = colorCache.get(sensorType);
  if (hit) return hit;
  const fam = familyOf(sensorType);
  let hue = FAMILY_HUE[fam];
  if (hue === undefined) {
    let h = 0;
    for (const ch of fam) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    hue = (h * 137.508) % 360;
  }
  const [l, c, dh] = VARIANT[variantOf(sensorType)]!;
  const out = `oklch(${l} ${c} ${((hue + dh) % 360 + 360) % 360})`;
  colorCache.set(sensorType, out);
  return out;
}

// ------------------------------------------------------------------ this viewer's own layout + grid
// Kept in the browser (a per-viewer convenience): every viewer can rearrange the board for
// themselves; the organization's layout (saved by admins) is what a viewer without one sees.
const LS = {
  get<T>(k: string): T | null {
    try {
      const v = localStorage.getItem(k);
      return v ? (JSON.parse(v) as T) : null;
    } catch {
      return null;
    }
  },
  set(k: string, v: unknown) {
    try {
      if (v === null) localStorage.removeItem(k);
      else localStorage.setItem(k, JSON.stringify(v));
    } catch {
      /* private window / storage blocked: the change lasts until reload */
    }
  },
};
const layoutKey = (app: ChartsApp, org: string, team?: string) => `zc8.charts.${app}.${org}.${team ?? ""}`;
export const loadMyLayout = (app: ChartsApp, org: string, team?: string) => LS.get<ChartLayout>(layoutKey(app, org, team));
export const saveMyLayout = (app: ChartsApp, org: string, team: string | undefined, l: ChartLayout | null) => LS.set(layoutKey(app, org, team), l);

// Columns of the grid and rows per screen ("auto" = as many as fit with readable charts).
export type GridPrefs = { cols: number; rows: number | "auto" };
export const DEFAULT_GRID: GridPrefs = { cols: 5, rows: "auto" };
export const loadGrid = (app: ChartsApp): GridPrefs => ({ ...DEFAULT_GRID, ...(LS.get<GridPrefs>(`zc8.charts.grid.${app}`) ?? {}) });
export const saveGrid = (app: ChartsApp, g: GridPrefs) => LS.set(`zc8.charts.grid.${app}`, g);
