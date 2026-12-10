import { useMemo } from "react";
import { queryOptions, useQuery } from "@tanstack/react-query";
import { addDays, composeEnergy, dayRange, type EnergyDay, type EnergyLive } from "@zc8/types";
import { API_URL, apiFetch } from "./api";
import { loadClosed } from "./day-cache";
import { PART_RETRY, everyOrRetry } from "./part-retry";
import { withTeam } from "./team-search";
import type { ChartLayout } from "./charts-board";
import { fmtNumber, locale } from "@/i18n";

// Energy Center API (apps/api/src/routes/energy-center.ts; DECISIONS.md D23). The dashboard comes in
// three parts (@zc8/types centers.ts) so each card loads on its own: live (every minute),
// closed days (kept in the browser, lib/day-cache.ts) and closed months -- composed by useEnergyData.

// span = width (of 12 columns) on xl screens; spans = its width on lg and 2xl screens (lib default when absent).
export type EnergyWidget = { id: string; widget: WidgetKind; span: number; spans?: { lg?: number; "2xl"?: number }; assets?: string[] };
export type EnergySettings = { contractedDemandKw: number | null; tariff: number | null; currency: string; pfTarget: number; layout?: EnergyWidget[]; charts?: ChartLayout };

// Dashboard widgets (features/energy/EnergyBoard.tsx) and the default arrangement.
export const WIDGET_KINDS = ["kpis", "consumption", "demand", "demandToday", "sectors", "quality", "cost", "alarms"] as const;
export type WidgetKind = (typeof WIDGET_KINDS)[number];
export const DEFAULT_LAYOUT: EnergyWidget[] = [
  { id: "w-kpis", widget: "kpis", span: 12 },
  { id: "w-consumption", widget: "consumption", span: 5 },
  { id: "w-demand", widget: "demand", span: 4 },
  { id: "w-sectors", widget: "sectors", span: 3 },
  { id: "w-quality", widget: "quality", span: 5 },
  { id: "w-cost", widget: "cost", span: 4 },
  { id: "w-alarms", widget: "alarms", span: 3 },
];
export type QualityRow = { key: string; unit: string; l1: number | null; l2: number | null; l3: number | null; total: number | null };
export type EnergyOverview = {
  settings: EnergySettings;
  updatedAt: string;
  meters: { deviceId: string; label: string; sector: string }[];
  status: { online: boolean; lastReadingAt: string | null };
  now: { powerKw: number | null; demandKw: number | null; todayKwh: number; pf: number | null; costToday: number | null };
  daily: { day: string; kwh: number; prevKwh: number | null }[];
  demand: { daily: { day: string; maxKw: number | null }[]; today: { t: number; kw: number }[]; monthMaxKw: number | null };
  sectors: { name: string; kwh: number; pct: number }[];
  quality: QualityRow[];
  cost: {
    monthKwh: number;
    monthCost: number | null;
    projectedKwh: number | null;
    projectedCost: number | null;
    prevMonthKwh: number;
    prevMonthCost: number | null;
    months: { month: string; kwh: number; cost: number | null }[];
  };
  alerts: { id: string; severity: "info" | "warning" | "critical"; message: string; startedAt: string; resolvedAt: string | null }[];
};

async function json<T>(res: Response): Promise<T> {
  if (!res.ok) throw new Error(((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? `${res.status}`);
  return res.json() as Promise<T>;
}


const assetsKey = (assets: string[]) => [...assets].sort().join(",");
const qs = (params: Record<string, string>) => {
  const u = new URLSearchParams(Object.entries(params).filter(([, v]) => v));
  return u.size ? `?${u}` : "";
};

// assets: only meters at/under these assets (a widget's filter); none = the whole org.
// team: a team's instance (?team=, D35) -- only that team's meters.
export const energyLiveQuery = (org: string, assets: string[] = [], team?: string) =>
  queryOptions({
    queryKey: ["energy", org, "live", assetsKey(assets), team ?? ""],
    queryFn: async () => json<EnergyLive>(await apiFetch(withTeam(`${API_URL}/api/orgs/${org}/energy/live${qs({ assets: assetsKey(assets) })}`, team))),
    refetchInterval: everyOrRetry(60_000),
    ...PART_RETRY,
  });

// Closed days from last month's first day to yesterday: cached in the browser, so only days not
// seen before are fetched (normally just yesterday, once a day).
export const energyDaysQuery = (org: string, assets: string[], team: string | undefined, live: EnergyLive | undefined) =>
  queryOptions({
    queryKey: ["energy", org, "days", assetsKey(assets), team ?? "", live?.sig, live?.period.lastMonthStart, live?.period.today],
    queryFn: () => {
      const p = live!.period;
      return loadClosed<EnergyDay>({
        base: `energy|${org}|${team ?? ""}|${assetsKey(assets)}`,
        sig: live!.sig,
        periods: p.today > p.lastMonthStart ? dayRange(p.lastMonthStart, addDays(p.today, -1)) : [],
        keyOf: (r) => r.day,
        keepFrom: p.lastMonthStart,
        fetchRange: async (from, to) => {
          const r = await json<{ sig: string; days: EnergyDay[] }>(await apiFetch(withTeam(`${API_URL}/api/orgs/${org}/energy/days${qs({ from, to, assets: assetsKey(assets) })}`, team)));
          return { sig: r.sig, rows: r.days };
        },
      });
    },
    enabled: !!live,
    staleTime: Infinity,
    refetchInterval: everyOrRetry(false),
    ...PART_RETRY,
  });

// The 5 closed months before this one (cost history) -- immutable, cached like the days.
const prevMonth = (m: string) => addDays(`${m}-01`, -1).slice(0, 7);
export const energyMonthsQuery = (org: string, assets: string[], team: string | undefined, live: EnergyLive | undefined) =>
  queryOptions({
    queryKey: ["energy", org, "months", assetsKey(assets), team ?? "", live?.sig, live?.period.monthStart],
    queryFn: () => {
      const months: string[] = [];
      for (let m = prevMonth(live!.period.monthStart.slice(0, 7)); months.length < 5; m = prevMonth(m)) months.unshift(m);
      return loadClosed<{ month: string; kwh: number }>({
        base: `energy-months|${org}|${team ?? ""}|${assetsKey(assets)}`,
        sig: live!.sig,
        periods: months,
        keyOf: (r) => r.month,
        keepFrom: months[0]!,
        fetchRange: async () => {
          const r = await json<{ sig: string; months: { month: string; kwh: number }[] }>(await apiFetch(withTeam(`${API_URL}/api/orgs/${org}/energy/months${qs({ assets: assetsKey(assets) })}`, team)));
          return { sig: r.sig, rows: r.months };
        },
      });
    },
    enabled: !!live,
    staleTime: Infinity,
    refetchInterval: everyOrRetry(false),
    ...PART_RETRY,
  });

// The dashboard, composed from whatever parts have arrived (undefined until the live part has).
// Cards check their own parts (ENERGY_NEEDS + PartState) before trusting days/months numbers.
export function useEnergyData(org: string, assets: string[] = [], team?: string, enabled = true) {
  const live = useQuery({ ...energyLiveQuery(org, assets, team), enabled });
  const days = useQuery({ ...energyDaysQuery(org, assets, team, live.data), enabled: enabled && !!live.data });
  const months = useQuery({ ...energyMonthsQuery(org, assets, team, live.data), enabled: enabled && !!live.data });
  const data = useMemo(
    () => (live.data ? (composeEnergy(live.data, days.data ?? null, months.data ? { months: months.data } : null) as EnergyOverview) : undefined),
    [live.data, days.data, months.data],
  );
  return { data, live, days, months };
}
export type EnergyParts = Omit<ReturnType<typeof useEnergyData>, "data">;
// Which parts each card needs before it shows numbers.
export const ENERGY_NEEDS: Record<WidgetKind, ("live" | "days" | "months")[]> = {
  kpis: ["live"],
  consumption: ["live", "days"],
  demand: ["live", "days"],
  demandToday: ["live"],
  sectors: ["live", "days"],
  quality: ["live"],
  cost: ["live", "days", "months"],
  alarms: ["live"],
};
export const partsOf = (p: EnergyParts, needs: ("live" | "days" | "months")[]) => needs.map((n) => p[n]);

// Total kW over a zoomed window at a finer resolution (DECISIONS.md D47): the demand chart asks
// for the visible window once a zoom settles; the server picks the bucket (down to 1 minute).
export const energySeriesQuery = (org: string, assets: string[], team: string | undefined, from: number, to: number, points: number) =>
  queryOptions({
    queryKey: ["energy", org, "series", assetsKey(assets), team ?? "", from, to, points],
    queryFn: async () =>
      json<{ bucketSec: number; points: { t: number; kw: number }[] }>(
        await apiFetch(withTeam(`${API_URL}/api/orgs/${org}/energy/series${qs({ from: String(Math.floor(from)), to: String(Math.ceil(to)), points: String(points), assets: assetsKey(assets) })}`, team)),
      ),
    staleTime: 60_000,
    placeholderData: (prev) => prev,
  });

export const energyAssetsQuery = (org: string, team?: string) =>
  queryOptions({
    queryKey: ["energy", org, "assets", team ?? ""],
    queryFn: async () => json<{ id: string; name: string; meters: number }[]>(await apiFetch(withTeam(`${API_URL}/api/orgs/${org}/energy/assets`, team))),
    staleTime: 5 * 60_000,
  });

export const energyQualityQuery = (org: string, meter: string | null, team?: string) =>
  queryOptions({
    ...PART_RETRY,
    queryKey: ["energy", org, "quality", meter, team ?? ""],
    queryFn: async () =>
      json<{ rows: QualityRow[]; history: { sensorType: string; points: { t: number; v: number }[] }[] }>(
        await apiFetch(withTeam(`${API_URL}/api/orgs/${org}/energy/quality${meter ? `?meter=${meter}` : ""}`, team)),
      ),
    refetchInterval: everyOrRetry(60_000),
  });

export async function saveEnergySettings(org: string, body: Partial<EnergySettings>) {
  return json<EnergySettings>(
    await apiFetch(`${API_URL}/api/orgs/${org}/energy/settings`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  );
}

export const ENERGY_TABS = ["overview", "charts", "demand", "sectors", "quality", "cost", "settings"] as const;
export type EnergyTab = (typeof ENERGY_TABS)[number];

export const num = (n: number | null | undefined, digits = 0) => (n === null || n === undefined || !Number.isFinite(n) ? "—" : fmtNumber(n, { maximumFractionDigits: digits, minimumFractionDigits: digits }));
export const money = (n: number | null | undefined, currency: string) =>
  n === null || n === undefined ? "—" : n.toLocaleString(locale, { style: "currency", currency, minimumFractionDigits: n >= 1000 ? 0 : 2, maximumFractionDigits: n >= 1000 ? 0 : 2 });
// Same palette for every sector/series chart, theme-aware via --chart-*.
export const SECTOR_COLORS = ["var(--chart-1)", "var(--chart-2)", "var(--chart-3)", "var(--chart-4)", "var(--chart-5)", "oklch(0.7 0.12 230)", "oklch(0.65 0.02 250)"];

