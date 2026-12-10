import { queryOptions } from "@tanstack/react-query";
import { API_URL, apiFetch } from "./api";
import { withTeam } from "./team-search";

// Irrigation app API (apps/api/src/routes/irrigation.ts; DECISIONS.md D51). Layout coordinates are
// meters from the site's top-left corner.

export const BACKGROUNDS = ["soccer", "plot", "blank"] as const;
export type Background = (typeof BACKGROUNDS)[number];
export const ASSET_KINDS = ["sprinkler", "valve", "pump", "tank", "source"] as const;
export const DEVICE_KINDS = ["soil", "hydrometer", "pressure", "weather"] as const;
export const ELEMENT_KINDS = [...ASSET_KINDS, ...DEVICE_KINDS] as const;
export type ElementKind = (typeof ELEMENT_KINDS)[number];
export const NOTE_KINDS = ["note", "irrigation", "fertilizer", "mowing", "rain", "sowing", "other"] as const;
export type NoteKind = (typeof NOTE_KINDS)[number];
export const EXPERIMENT_STATUSES = ["planned", "running", "done"] as const;

// Sensor types an element of each kind reads from its device (mirrors the API's KIND_TYPES).
export const KIND_TYPES: Record<ElementKind, string[]> = {
  soil: ["soil_moisture", "soil_moisture_raw", "soil_temp", "electrical_conductivity"],
  hydrometer: ["pulse_count", "water_flow"],
  pressure: ["water_pressure"],
  weather: ["air_temp", "air_rh", "rain_depth", "wind_speed", "wind_dir", "solar_rad"],
  valve: ["solenoid_valve_status"],
  sprinkler: [],
  pump: [],
  tank: ["water_level"],
  source: [],
};

export type Pt = [number, number];
export type Pipe = { id: string; from: string; to: string; bends?: Pt[]; label?: string };
export type Zone = { id: string; name: string; color?: string; polygon: Pt[]; valve?: string | null; meter?: string | null; targetMin?: number | null; targetMax?: number | null };
export type ElementConfig = {
  radius?: number;
  arc?: number;
  depths?: Record<string, number>;
  calibration?: Record<string, { a: number; b: number }>;
  litersPerPulse?: number;
  channel?: number;
};
export type Element = { id: string; kind: ElementKind; name: string; x: number; y: number; assetId: string | null; deviceId: string | null; config: ElementConfig };
export type Treatment = { id: string; name: string; zones: string[]; description?: string };
export type Experiment = {
  id: string;
  siteId: string;
  name: string;
  description: string | null;
  status: (typeof EXPERIMENT_STATUSES)[number];
  startsOn: string;
  endsOn: string | null;
  treatments: Treatment[];
};
export type Site = {
  id: string;
  name: string;
  description: string | null;
  teamId: string | null;
  background: Background;
  widthM: number;
  lengthM: number;
  assetId: string | null;
  pipes: Pipe[];
  zones: Zone[];
};
export type PickerDevice = { id: string; model: string; label: string; sensors: { id: string; type: string; index: number | null; name: string | null }[] };
export type SiteDetail = { site: Site; canManage: boolean; canOperate: boolean; elements: Element[]; experiments: Experiment[]; devices: PickerDevice[] };
export type SiteSummary = {
  id: string;
  name: string;
  description: string | null;
  background: Background;
  widthM: number;
  lengthM: number;
  team: string | null;
  teamId: string | null;
  zones: number;
  elements: Partial<Record<ElementKind, number>>;
  canManage: boolean;
  canOperate: boolean;
};
export type SiteList = { team: { id: string; slug: string } | null; canCreate: boolean; owners: { org: boolean; teams: { id: string; slug: string }[] }; sites: SiteSummary[] };
export type Reading = {
  sensorId: string;
  type: string;
  index: number | null;
  name: string | null;
  v: number | null;
  t: number | null;
  depth: number | null;
  pct: number | null;
  litersLastHour?: number;
};
export type Live = { at: number; elements: Record<string, { lastSeen: number | null; readings: Reading[]; error: string | null }> };
export type Note = { id: string; at: string; kind: NoteKind; text: string; amount: number | null; unit: string | null; zones: string[]; createdBy: string | null };
export type ExperimentData = {
  from: string;
  to: string;
  series: { elementId: string; element: string; kind: ElementKind; sensorId: string; type: string; raw: string; index: number | null; depth: number | null; zone: string | null; points: [number, number][] }[];
  water: { elementId: string; element: string; zone: string | null; days: Record<string, number> }[];
  notes: Note[];
  failed: Record<string, string>;
};

async function json<T>(res: Response): Promise<T> {
  if (!res.ok) throw new Error(((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? `${res.status}`);
  return res.json() as Promise<T>;
}
const url = (org: string, team: string | undefined, path = "") => withTeam(`${API_URL}/api/orgs/${org}/irrigation${path}`, team);

export const sitesQuery = (org: string, team: string | undefined) =>
  queryOptions({ queryKey: ["irrigation", org, team ?? null], queryFn: async () => json<SiteList>(await apiFetch(url(org, team))) });

export const siteQuery = (org: string, team: string | undefined, id: string) =>
  queryOptions({ queryKey: ["irrigation", org, team ?? null, "site", id], queryFn: async () => json<SiteDetail>(await apiFetch(url(org, team, `/sites/${id}`))) });

export const liveQuery = (org: string, team: string | undefined, id: string) =>
  queryOptions({
    queryKey: ["irrigation", org, team ?? null, "live", id],
    queryFn: async () => json<Live>(await apiFetch(url(org, team, `/sites/${id}/live`))),
    refetchInterval: 60_000,
  });

export const experimentDataQuery = (org: string, team: string | undefined, id: string, range: { from?: string; to?: string }) =>
  queryOptions({
    queryKey: ["irrigation", org, team ?? null, "experiment", id, range.from ?? null, range.to ?? null],
    queryFn: async () => {
      const q = new URLSearchParams();
      if (range.from) q.set("from", range.from);
      if (range.to) q.set("to", range.to);
      return json<ExperimentData>(await apiFetch(url(org, team, `/experiments/${id}/data${q.size ? `?${q}` : ""}`)));
    },
  });

export async function irrigationCall<T = unknown>(org: string, team: string | undefined, method: "POST" | "PATCH" | "PUT" | "DELETE", path: string, body?: unknown) {
  return json<T>(
    await apiFetch(url(org, team, path), {
      method,
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    }),
  );
}

// UUIDv7 for new layout elements (the platform's id shape; the API stores the element under it).
export function uuidv7(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  let ms = Date.now();
  for (let i = 5; i >= 0; i--) {
    b[i] = ms & 0xff;
    ms = Math.floor(ms / 256);
  }
  b[6] = (b[6]! & 0x0f) | 0x70;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

// ── Derived state, shared by the layout and the panels ──────────────────────────────────────────
export const readingsOf = (live: Live | undefined, id: string) => live?.elements[id]?.readings ?? [];
export const valveOpen = (live: Live | undefined, e: Element): boolean | null => {
  const r = readingsOf(live, e.id).find((x) => x.type === "solenoid_valve_status" && x.v !== null);
  return r ? r.v! > 0 : null;
};
export const flowLh = (live: Live | undefined, e: Element) => readingsOf(live, e.id).find((x) => x.type === "pulse_count")?.litersLastHour ?? null;

// Average soil moisture (%) of the probes inside a zone, by depth (cm; null = depth not set).
export function zoneMoisture(z: Zone, els: Element[], live: Live | undefined) {
  const probes = els.filter((e) => e.kind === "soil" && inside([e.x, e.y], z.polygon));
  const vals = probes.flatMap((e) => readingsOf(live, e.id).filter((r) => r.pct !== null).map((r) => ({ depth: r.depth, pct: r.pct! })));
  const avg = vals.length ? vals.reduce((s, x) => s + x.pct, 0) / vals.length : null;
  // raw = probes report, but only uncalibrated raw values (no % to show yet)
  const raw = !vals.length && probes.some((e) => readingsOf(live, e.id).some((r) => r.type === "soil_moisture_raw" && r.v !== null));
  return { probes: probes.length, avg, values: vals, raw };
}
export function zoneStatus(z: Zone, avg: number | null): "dry" | "ok" | "wet" | "unknown" {
  if (avg === null || (z.targetMin == null && z.targetMax == null)) return "unknown";
  if (z.targetMin != null && avg < z.targetMin) return "dry";
  if (z.targetMax != null && avg > z.targetMax) return "wet";
  return "ok";
}

export function inside([x, y]: Pt, poly: Pt[]) {
  let r = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i]!;
    const [xj, yj] = poly[j]!;
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) r = !r;
  }
  return r;
}

// Pipes that carry water now: walk downstream from the roots (elements no pipe feeds), stopping at
// valves known to be closed; water moves when a hydrometer upstream shows flow in the last hour.
export function pressurizedPipes(els: Element[], pipes: Pipe[], live: Live | undefined) {
  const byId = new Map(els.map((e) => [e.id, e]));
  const fed = new Set(pipes.map((p) => p.to));
  const out = new Map<string, Pipe[]>();
  for (const p of pipes) out.set(p.from, [...(out.get(p.from) ?? []), p]);
  const reached = new Set<string>();
  const flowing = new Set<string>();
  const walk = (id: string, moving: boolean, seen: Set<string>) => {
    if (seen.has(id)) return;
    seen.add(id);
    const e = byId.get(id);
    if (e?.kind === "valve" && valveOpen(live, e) === false) return;
    const here = moving || (e?.kind === "hydrometer" && (flowLh(live, e) ?? 0) > 0);
    for (const p of out.get(id) ?? []) {
      reached.add(p.id);
      if (here) flowing.add(p.id);
      walk(p.to, here, seen);
    }
  };
  for (const e of els) if (!fed.has(e.id)) walk(e.id, false, new Set());
  return { reached, flowing };
}

export const fmtAgo = (ms: number | null, now = Date.now()) => {
  if (!ms) return null;
  const m = Math.round((now - ms) / 60_000);
  return m < 60 ? `${m} min` : m < 48 * 60 ? `${Math.round(m / 60)} h` : `${Math.round(m / 1440)} d`;
};
