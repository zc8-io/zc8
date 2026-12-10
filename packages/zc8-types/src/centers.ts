// Energy / Water Centers (DECISIONS.md D23/D24): the dashboard is assembled from three
// independently fetched parts, so each card loads (and fails, and retries) on its own and the
// immutable part can live in the browser:
//   live   -- now, today, latest readings, alerts (changes every minute; never cached long)
//   days   -- one row per CLOSED local day (never changes once the day is over: cached by the
//             browser, apps/web/src/lib/day-cache.ts, and per day in apps/api's memory)
//   months -- closed months' totals (Energy cost history; immutable too)
// compose* below are the one place the parts become the dashboard -- used by apps/api (GET
// .../overview, lobby displays) and by apps/web, so both always show the same numbers.

// ── local day keys ("YYYY-MM-DD", the org's wall-clock day) ──────────────────────────────────
const DAY_MS = 86_400_000;
const keyMs = (k: string) => Date.UTC(Number(k.slice(0, 4)), Number(k.slice(5, 7)) - 1, Number(k.slice(8, 10)));
const msKey = (ms: number) => new Date(ms).toISOString().slice(0, 10);
export const addDays = (k: string, n: number) => msKey(keyMs(k) + n * DAY_MS);
export function dayRange(from: string, to: string): string[] {
  const out: string[] = [];
  for (let t = keyMs(from), end = keyMs(to); t <= end && out.length < 1000; t += DAY_MS) out.push(msKey(t));
  return out;
}
export const isDayKey = (s: unknown): s is string => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && msKey(keyMs(s)) === s;
export const monthOf = (k: string) => k.slice(0, 7);

// The dates the dashboard needs, computed by the API in the org's time zone.
export type CenterPeriod = {
  today: string;
  monthStart: string; // first day of this month
  lastMonthStart: string;
  lastMonthEnd: string; // last day of last month (inclusive)
  elapsed: number; // fraction of this month elapsed (0..1)
};

// Top 6 sectors + "__other__", with shares.
function topSectors(m: Map<string, number>): { name: string; value: number; pct: number }[] {
  const sum = [...m.values()].reduce((a, b) => a + b, 0);
  const list = [...m].filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
  const rest = list.slice(6).reduce((a, x) => a + x[1], 0);
  return [...list.slice(0, 6), ...(list.length > 6 ? [["__other__", rest] as [string, number]] : [])].map(([name, value]) => ({ name, value, pct: sum ? (value / sum) * 100 : 0 }));
}
const addInto = (m: Map<string, number>, rec: Record<string, number> | undefined) => {
  for (const [k, v] of Object.entries(rec ?? {})) m.set(k, (m.get(k) ?? 0) + v);
};

// ── Energy ────────────────────────────────────────────────────────────────────────────────────
export type EnergyDay = { day: string; kwh: number; maxKw: number | null; sectors: Record<string, number> };
export type EnergyQualityRow = { key: string; unit: string; l1: number | null; l2: number | null; l3: number | null; total: number | null };
export type EnergyLive = {
  settings: { contractedDemandKw: number | null; tariff: number | null; currency: string; pfTarget: number; layout?: { id: string; widget: string; span: number; assets?: string[] }[] };
  updatedAt: string;
  // Changes when anything that shapes a closed day changes (meters, sectors): the browser drops
  // its cached days for the old signature.
  sig: string;
  period: CenterPeriod;
  meters: { deviceId: string; label: string; sector: string }[];
  status: { online: boolean; lastReadingAt: string | null };
  now: { powerKw: number | null; demandKw: number | null; pf: number | null };
  today: EnergyDay;
  demandToday: { t: number; kw: number }[];
  quality: EnergyQualityRow[];
  alerts: { id: string; severity: "info" | "warning" | "critical"; message: string; startedAt: string; resolvedAt: string | null }[];
};
export type EnergyMonths = { months: { month: string; kwh: number }[] };

// days: closed days covering at least lastMonthStart..yesterday (missing ones count as 0).
export function composeEnergy(live: EnergyLive, days: EnergyDay[] | null, months: EnergyMonths | null) {
  const p = live.period;
  const byDay = new Map((days ?? []).map((d) => [d.day, d]));
  byDay.set(p.today, live.today);
  const prevDays = dayRange(p.lastMonthStart, p.lastMonthEnd);
  const thisDays = dayRange(p.monthStart, p.today);
  const daily = thisDays.map((d) => {
    const prev = prevDays.find((x) => x.slice(8, 10) === d.slice(8, 10));
    return { day: d, kwh: byDay.get(d)?.kwh ?? 0, prevKwh: prev ? (byDay.get(prev)?.kwh ?? 0) : null };
  });
  const monthKwh = daily.reduce((a, d) => a + d.kwh, 0);
  const prevMonthKwh = prevDays.reduce((a, d) => a + (byDay.get(d)?.kwh ?? 0), 0);
  const demandDaily = thisDays.map((d) => ({ day: d, maxKw: byDay.get(d)?.maxKw ?? null }));
  const peaks = demandDaily.map((d) => d.maxKw).filter((x): x is number => x !== null);
  const sectors = new Map<string, number>();
  for (const d of thisDays) addInto(sectors, byDay.get(d)?.sectors);
  const tariff = live.settings.tariff;
  const todayKwh = live.today.kwh;
  const projectedKwh = p.elapsed > 0 ? monthKwh / p.elapsed : null;
  const monthSeries = [...(months?.months ?? []), { month: monthOf(p.today), kwh: monthKwh }];
  return {
    settings: live.settings,
    updatedAt: live.updatedAt,
    meters: live.meters,
    status: live.status,
    now: { ...live.now, todayKwh, costToday: tariff ? todayKwh * tariff : null },
    daily,
    demand: { daily: demandDaily, today: live.demandToday, monthMaxKw: peaks.length ? Math.max(...peaks) : null },
    sectors: topSectors(sectors).map((s) => ({ name: s.name, kwh: s.value, pct: s.pct })),
    quality: live.quality,
    cost: {
      monthKwh,
      monthCost: tariff ? monthKwh * tariff : null,
      projectedKwh,
      projectedCost: tariff && projectedKwh !== null ? projectedKwh * tariff : null,
      prevMonthKwh,
      prevMonthCost: tariff ? prevMonthKwh * tariff : null,
      months: monthSeries.map((x) => ({ ...x, cost: tariff ? x.kwh * tariff : null })),
    },
    alerts: live.alerts,
  };
}
export type EnergyOverviewData = ReturnType<typeof composeEnergy>;

// ── Water ─────────────────────────────────────────────────────────────────────────────────────
export type WaterDay = { day: string; m3: number; sectors: Record<string, number>; meters: Record<string, number> };
export type WaterTankConfig = { maxLevelM: number | null; capacityM3: number | null; lowPct: number; highPct: number };
export type WaterLive = {
  settings: {
    tariffM3: number | null;
    currency: string;
    defaultLitersPerPulse: number;
    meters: Record<string, { litersPerPulse?: number }>;
    tanks: Record<string, Partial<WaterTankConfig>>;
  };
  updatedAt: string;
  sig: string; // meters, sectors and liters-per-pulse: a change re-reads the browser's days
  period: CenterPeriod;
  meters: {
    deviceId: string;
    label: string;
    sector: string;
    litersPerPulse: number;
    lastPulses: number | null;
    lastReadingAt: string | null;
    online: boolean;
    flowM3h: number | null;
  }[];
  tanks: {
    deviceId: string;
    label: string;
    sector: string;
    config: WaterTankConfig;
    levelM: number | null;
    pct: number | null;
    volumeM3: number | null;
    status: "ok" | "low" | "high" | "unconfigured" | "nodata";
    lastReadingAt: string | null;
    online: boolean;
    trend: { t: number; v: number }[];
  }[];
  today: WaterDay;
};

export function composeWater(live: WaterLive, days: WaterDay[] | null) {
  const p = live.period;
  const byDay = new Map((days ?? []).map((d) => [d.day, d]));
  byDay.set(p.today, live.today);
  const prevDays = dayRange(p.lastMonthStart, p.lastMonthEnd);
  const thisDays = dayRange(p.monthStart, p.today);
  const daily = thisDays.map((d) => {
    const prev = prevDays.find((x) => x.slice(8, 10) === d.slice(8, 10));
    return { day: d, m3: byDay.get(d)?.m3 ?? 0, prevM3: prev ? (byDay.get(prev)?.m3 ?? 0) : null };
  });
  const monthM3 = daily.reduce((a, d) => a + d.m3, 0);
  const prevMonthM3 = prevDays.reduce((a, d) => a + (byDay.get(d)?.m3 ?? 0), 0);
  const sectors = new Map<string, number>();
  const perMeter = new Map<string, number>();
  for (const d of thisDays) {
    addInto(sectors, byDay.get(d)?.sectors);
    addInto(perMeter, byDay.get(d)?.meters);
  }
  const tariff = live.settings.tariffM3;
  const elapsed = Math.min(1, p.elapsed);
  const roster = live.meters.map((m) => ({ ...m, todayM3: live.today.meters[m.deviceId] ?? 0, monthM3: perMeter.get(m.deviceId) ?? 0 }));
  return {
    settings: live.settings,
    updatedAt: live.updatedAt,
    kpis: {
      todayM3: live.today.m3,
      monthM3,
      projectedM3: elapsed > 0 ? monthM3 / elapsed : null,
      projectedCost: tariff && elapsed > 0 ? (monthM3 / elapsed) * tariff : null,
      prevMonthM3,
      monthCost: tariff ? monthM3 * tariff : null,
      flowM3h: roster.some((r) => r.flowM3h !== null) ? roster.reduce((a, r) => a + (r.flowM3h ?? 0), 0) : null,
      tanksLow: live.tanks.filter((t) => t.status === "low").length,
      metersOffline: roster.filter((r) => !r.online).length,
    },
    daily,
    byAsset: topSectors(sectors).map((s) => ({ name: s.name, m3: s.value, pct: s.pct })),
    meters: roster,
    tanks: live.tanks,
  };
}
export type WaterOverviewData = ReturnType<typeof composeWater>;

// Small, stable signature of what shapes a closed day (FNV-1a, hex).
export function signature(parts: string[]): string {
  let h = 0x811c9dc5;
  for (const ch of parts.join("|")) {
    h ^= ch.charCodeAt(0);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}
