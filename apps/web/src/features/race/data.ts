// Race analysis data layer (DECISIONS.md D26): a session is a set of channels, each a time series
// (t in epoch ms, sorted). Sources: the logged CAN telemetry (apps/api/src/routes/race.ts) or a
// CSV/TSV export (i2 Pro, MoTeC, RaceStudio, a spreadsheet: one time column + one column per
// channel). Laps come from GPS: each pass close to the start/finish beacon closes a lap.

export type Channel = { name: string; t: Float64Array; v: Float64Array };
export type Session = { label: string; t0: number; t1: number; channels: Map<string, Channel> };
export type Lap = { n: number; start: number; end: number; time: number };

// Channels shown first when present (logged CAN names, then common export names).
const PREFERRED = [
  "gps_speed",
  "ground_speed",
  "speed",
  "engine_rpm",
  "rpm",
  "throttle_position",
  "throttle",
  "brake_pressure_front",
  "brake",
  "steering_angle",
  "steering",
  "g_force_lateral",
  "lateral_g",
  "g_force_longitudinal",
  "gear",
];
export const LAT = ["latitude", "lat", "gps_latitude"];
export const LON = ["longitude", "lon", "lng", "gps_longitude"];
const SPEED = ["gps_speed", "ground_speed", "speed", "vehicle_speed"];

export const find = (s: Session, names: string[]) => names.map((n) => s.channels.get(n)).find((c): c is Channel => !!c && c.t.length > 1);

export function defaultChannels(s: Session): string[] {
  const names = [...s.channels.keys()];
  const picked = PREFERRED.filter((n) => names.includes(n) && !LAT.includes(n) && !LON.includes(n));
  const rest = names.filter((n) => !picked.includes(n) && !LAT.includes(n) && !LON.includes(n));
  return [...picked, ...rest].slice(0, 5);
}

export function fromColumns(label: string, cols: Record<string, { t: number[]; v: number[] }>): Session {
  const channels = new Map<string, Channel>();
  let t0 = Infinity;
  let t1 = -Infinity;
  for (const [name, c] of Object.entries(cols)) {
    if (c.t.length < 2) continue;
    const idx = c.t.map((_, i) => i).sort((a, b) => c.t[a]! - c.t[b]!);
    const ch = { name, t: Float64Array.from(idx, (i) => c.t[i]!), v: Float64Array.from(idx, (i) => c.v[i]!) };
    channels.set(name, ch);
    t0 = Math.min(t0, ch.t[0]!);
    t1 = Math.max(t1, ch.t[ch.t.length - 1]!);
  }
  return { label, t0, t1, channels };
}

const norm = (h: string) =>
  h
    .trim()
    .replace(/^"|"$/g, "")
    .replace(/\s*[[(].*?[)\]]\s*$/, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_|_$/g, "");

// CSV/TSV/semicolon text -> session. The time column is the first one named like time/timestamp;
// values > 1e11 are epoch ms, otherwise seconds from the start of the log.
export function parseDelimited(label: string, text: string): Session {
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length);
  if (lines.length < 3) throw new Error("the file has no data rows");
  const sample = lines.slice(0, 5).join("\n");
  const delim = [";", "\t", ","].map((d) => [d, sample.split(d).length] as const).sort((a, b) => b[1] - a[1])[0]![0];
  // Skip leading metadata lines (i2/MoTeC put a few before the header): the header is the first
  // line with as many fields as the data rows below it.
  const width = lines[lines.length - 1]!.split(delim).length;
  const headerAt = lines.findIndex((l) => l.split(delim).length === width);
  const header = lines[headerAt]!.split(delim).map(norm);
  const timeCol = header.findIndex((h) => /^(time|timestamp|t|time_s|time_ms|elapsed)$/.test(h) || h.startsWith("time"));
  if (timeCol < 0) throw new Error("no time column (name one column “Time”)");
  const decimalComma = delim === ";";
  const num = (s: string) => Number((decimalComma ? s.replace(",", ".") : s).trim().replace(/^"|"$/g, ""));
  const rows = lines.slice(headerAt + 1).map((l) => l.split(delim));
  const firstT = num(rows.find((r) => Number.isFinite(num(r[timeCol] ?? "")))?.[timeCol] ?? "0");
  const toMs = firstT > 1e11 ? (x: number) => x : (x: number) => x * 1000;
  const base = firstT > 1e11 ? 0 : Date.UTC(2000, 0, 1);
  const cols: Record<string, { t: number[]; v: number[] }> = {};
  header.forEach((h, i) => {
    if (i !== timeCol && h) cols[h] = { t: [], v: [] };
  });
  for (const r of rows) {
    const tv = num(r[timeCol] ?? "");
    if (!Number.isFinite(tv)) continue;
    const tt = base + toMs(tv);
    header.forEach((h, i) => {
      if (i === timeCol || !h) return;
      const v = num(r[i] ?? "");
      if (Number.isFinite(v) && (r[i] ?? "").trim() !== "") {
        cols[h]!.t.push(tt);
        cols[h]!.v.push(v);
      }
    });
  }
  return fromColumns(label, cols);
}

// Index of the last sample with t <= x (binary search); -1 if before the first.
export function lowerIndex(t: Float64Array, x: number) {
  let lo = 0;
  let hi = t.length - 1;
  if (!t.length || x < t[0]!) return -1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (t[mid]! <= x) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

// Linearly interpolated value at time x (null outside the channel).
export function valueAt(c: Channel, x: number): number | null {
  const i = lowerIndex(c.t, x);
  if (i < 0 || x > c.t[c.t.length - 1]!) return null;
  if (i === c.t.length - 1) return c.v[i]!;
  const t0 = c.t[i]!;
  const t1 = c.t[i + 1]!;
  return t1 === t0 ? c.v[i]! : c.v[i]! + ((c.v[i + 1]! - c.v[i]!) * (x - t0)) / (t1 - t0);
}

const R_EARTH = 6_371_000;
export function metersBetween(lat1: number, lon1: number, lat2: number, lon2: number) {
  const toRad = Math.PI / 180;
  const x = (lon2 - lon1) * toRad * Math.cos(((lat1 + lat2) / 2) * toRad);
  const y = (lat2 - lat1) * toRad;
  return Math.sqrt(x * x + y * y) * R_EARTH;
}

// Cumulative distance (m) at every sample of a reference timebase: from a speed channel (km/h)
// when there is one, else from GPS positions.
export function distanceTrack(s: Session): Channel | null {
  const speed = find(s, SPEED);
  if (speed) {
    const d = new Float64Array(speed.t.length);
    for (let i = 1; i < speed.t.length; i++) {
      const dt = (speed.t[i]! - speed.t[i - 1]!) / 1000;
      d[i] = d[i - 1]! + (dt > 0 && dt < 5 ? ((speed.v[i]! + speed.v[i - 1]!) / 2 / 3.6) * dt : 0);
    }
    return { name: "distance", t: speed.t, v: d };
  }
  const lat = find(s, LAT);
  const lon = find(s, LON);
  if (!lat || !lon) return null;
  const d = new Float64Array(lat.t.length);
  for (let i = 1; i < lat.t.length; i++) {
    const lo1 = valueAt(lon, lat.t[i - 1]!);
    const lo2 = valueAt(lon, lat.t[i]!);
    d[i] = d[i - 1]! + (lo1 === null || lo2 === null ? 0 : metersBetween(lat.v[i - 1]!, lo1, lat.v[i]!, lo2));
  }
  return { name: "distance", t: lat.t, v: d };
}

export type Beacon = { lat: number; lon: number };

// Default start/finish: where the car is when it first moves (speed > 15 km/h), else the first fix.
export function defaultBeacon(s: Session): Beacon | null {
  const lat = find(s, LAT);
  const lon = find(s, LON);
  if (!lat || !lon) return null;
  const speed = find(s, SPEED);
  let at = lat.t[0]!;
  if (speed) {
    for (let i = 0; i < speed.t.length; i++) {
      if (speed.v[i]! > 15) {
        at = speed.t[i]!;
        break;
      }
    }
  }
  const la = valueAt(lat, at);
  const lo = valueAt(lon, at);
  return la === null || lo === null ? null : { lat: la, lon: lo };
}

// A lap closes each time the car comes within `radius` of the beacon after having been at least
// 3x that far away; the crossing time is the closest approach.
export function detectLaps(s: Session, beacon: Beacon | null, radius = 20): Lap[] {
  const lat = find(s, LAT);
  const lon = find(s, LON);
  if (!beacon || !lat || !lon) return [{ n: 1, start: s.t0, end: s.t1, time: s.t1 - s.t0 }];
  const crossings: number[] = [];
  let armed = false;
  let best: { d: number; t: number } | null = null;
  for (let i = 0; i < lat.t.length; i++) {
    const lo = valueAt(lon, lat.t[i]!);
    if (lo === null) continue;
    const d = metersBetween(lat.v[i]!, lo, beacon.lat, beacon.lon);
    if (d > radius * 3) {
      if (best) {
        crossings.push(best.t);
        best = null;
      }
      armed = true;
    } else if (d <= radius && armed) {
      if (!best || d < best.d) best = { d, t: lat.t[i]! };
    } else if (d > radius && best) {
      crossings.push(best.t);
      best = null;
      armed = false;
    }
  }
  if (best) crossings.push(best.t);
  const laps: Lap[] = [];
  for (let i = 1; i < crossings.length; i++) {
    const time = crossings[i]! - crossings[i - 1]!;
    if (time > 10_000) laps.push({ n: laps.length + 1, start: crossings[i - 1]!, end: crossings[i]!, time });
  }
  return laps.length ? laps : [{ n: 1, start: s.t0, end: s.t1, time: s.t1 - s.t0 }];
}

export function stats(c: Channel | undefined, from: number, to: number) {
  if (!c) return null;
  const a = Math.max(0, lowerIndex(c.t, from));
  let max = -Infinity;
  let min = Infinity;
  let sum = 0;
  let n = 0;
  for (let i = a; i < c.t.length && c.t[i]! <= to; i++) {
    if (c.t[i]! < from) continue;
    const v = c.v[i]!;
    max = Math.max(max, v);
    min = Math.min(min, v);
    sum += v;
    n++;
  }
  return n ? { min, max, avg: sum / n } : null;
}

// Lap time difference along the lap (s), vs a reference lap, sampled every `step` meters.
export function deltaTrace(dist: Channel, lap: Lap, ref: Lap, step = 5) {
  const timeAtDistance = (l: Lap) => {
    const i0 = Math.max(0, lowerIndex(dist.t, l.start));
    const d0 = dist.v[i0]!;
    const xs: number[] = [];
    const ts: number[] = [];
    for (let i = i0; i < dist.t.length && dist.t[i]! <= l.end; i++) {
      xs.push(dist.v[i]! - d0);
      ts.push(dist.t[i]! - l.start);
    }
    return { xs, ts };
  };
  const a = timeAtDistance(lap);
  const b = timeAtDistance(ref);
  const len = Math.min(a.xs.at(-1) ?? 0, b.xs.at(-1) ?? 0);
  const interp = (xs: number[], ts: number[], x: number) => {
    let lo = 0;
    let hi = xs.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (xs[mid]! <= x) lo = mid;
      else hi = mid - 1;
    }
    if (lo >= xs.length - 1) return ts[ts.length - 1]!;
    const f = xs[lo + 1]! === xs[lo]! ? 0 : (x - xs[lo]!) / (xs[lo + 1]! - xs[lo]!);
    return ts[lo]! + f * (ts[lo + 1]! - ts[lo]!);
  };
  const x: number[] = [];
  const y: number[] = [];
  for (let d = 0; d <= len; d += step) {
    x.push(d);
    y.push((interp(a.xs, a.ts, d) - interp(b.xs, b.ts, d)) / 1000);
  }
  return { x: Float64Array.from(x), y: Float64Array.from(y) };
}

export const fmtLap = (ms: number) => {
  const m = Math.floor(ms / 60_000);
  const s = (ms % 60_000) / 1000;
  return `${m}:${s.toFixed(3).padStart(6, "0")}`;
};

export { clampView, type View } from "@/components/charts/view";

