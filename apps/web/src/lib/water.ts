import { useMemo } from "react";
import type { ChartLayout } from "./charts-board";
import { queryOptions, useQuery } from "@tanstack/react-query";
import { addDays, composeWater, dayRange, type WaterDay, type WaterLive } from "@zc8/types";
import { API_URL, apiFetch } from "./api";
import { withTeam } from "./team-search";
import { loadClosed } from "./day-cache";
import { PART_RETRY, everyOrRetry } from "./part-retry";

// Water Center API (apps/api/src/routes/water-center.ts; DECISIONS.md D24). Two parts
// (@zc8/types centers.ts): live (every minute) and closed days (kept in the browser,
// lib/day-cache.ts), composed by useWaterData; each card waits only for what it shows.

export type TankConfig = { maxLevelM: number | null; capacityM3: number | null; lowPct: number; highPct: number };
export type WaterSettings = {
  tariffM3: number | null;
  currency: string;
  defaultLitersPerPulse: number;
  meters: Record<string, { litersPerPulse?: number }>;
  tanks: Record<string, Partial<TankConfig>>;
  charts?: ChartLayout; // Charts tab (components/charts/ChartsBoard.tsx)
};
export type Tank = {
  deviceId: string;
  label: string;
  sector: string;
  config: TankConfig;
  levelM: number | null;
  pct: number | null;
  volumeM3: number | null;
  status: "ok" | "low" | "high" | "unconfigured" | "nodata";
  lastReadingAt: string | null;
  online: boolean;
  trend: { t: number; v: number }[];
};
export type Hydrometer = {
  deviceId: string;
  label: string;
  sector: string;
  litersPerPulse: number;
  lastPulses: number | null;
  lastReadingAt: string | null;
  online: boolean;
  todayM3: number;
  monthM3: number;
  flowM3h: number | null;
};
export type WaterOverview = {
  settings: WaterSettings;
  updatedAt: string;
  kpis: {
    todayM3: number;
    monthM3: number;
    projectedM3: number | null;
    projectedCost: number | null;
    prevMonthM3: number;
    monthCost: number | null;
    flowM3h: number | null;
    tanksLow: number;
    metersOffline: number;
  };
  daily: { day: string; m3: number; prevM3: number | null }[];
  byAsset: { name: string; m3: number; pct: number }[];
  meters: Hydrometer[];
  tanks: Tank[];
};

async function json<T>(res: Response): Promise<T> {
  if (!res.ok) throw new Error(((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? `${res.status}`);
  return res.json() as Promise<T>;
}

// team: a team's instance (?team=, D35) -- only that team's hydrometers and tanks.
const assetsKey = (assets: string[]) => [...assets].sort().join(",");
const qs = (params: Record<string, string>) => {
  const u = new URLSearchParams(Object.entries(params).filter(([, v]) => v));
  return u.size ? `?${u}` : "";
};
export const waterLiveQuery = (org: string, assets: string[] = [], team?: string) =>
  queryOptions({
    queryKey: ["water", org, "live", assetsKey(assets), team ?? ""],
    queryFn: async () => json<WaterLive>(await apiFetch(withTeam(`${API_URL}/api/orgs/${org}/water/live${qs({ assets: assetsKey(assets) })}`, team))),
    refetchInterval: everyOrRetry(60_000),
    ...PART_RETRY,
  });
export const waterDaysQuery = (org: string, assets: string[], team: string | undefined, live: WaterLive | undefined) =>
  queryOptions({
    queryKey: ["water", org, "days", assetsKey(assets), team ?? "", live?.sig, live?.period.lastMonthStart, live?.period.today],
    queryFn: () => {
      const p = live!.period;
      return loadClosed<WaterDay>({
        base: `water|${org}|${team ?? ""}|${assetsKey(assets)}`,
        sig: live!.sig,
        periods: p.today > p.lastMonthStart ? dayRange(p.lastMonthStart, addDays(p.today, -1)) : [],
        keyOf: (r) => r.day,
        keepFrom: p.lastMonthStart,
        fetchRange: async (from, to) => {
          const r = await json<{ sig: string; days: WaterDay[] }>(await apiFetch(withTeam(`${API_URL}/api/orgs/${org}/water/days${qs({ from, to, assets: assetsKey(assets) })}`, team)));
          return { sig: r.sig, rows: r.days };
        },
      });
    },
    enabled: !!live,
    staleTime: Infinity,
    refetchInterval: everyOrRetry(false),
    ...PART_RETRY,
  });
export function useWaterData(org: string, assets: string[] = [], team?: string) {
  const live = useQuery(waterLiveQuery(org, assets, team));
  const days = useQuery({ ...waterDaysQuery(org, assets, team, live.data), enabled: !!live.data });
  const data = useMemo(() => (live.data ? (composeWater(live.data, days.data ?? null) as WaterOverview) : undefined), [live.data, days.data]);
  return { data, live, days };
}
export const waterAssetsQuery = (org: string, team?: string) =>
  queryOptions({
    queryKey: ["water", org, "assets", team ?? ""],
    queryFn: async () => json<{ id: string; name: string; units: number }[]>(await apiFetch(withTeam(`${API_URL}/api/orgs/${org}/water/assets`, team))),
    staleTime: 5 * 60_000,
  });
export async function saveWaterSettings(org: string, body: Partial<WaterSettings>) {
  return json<WaterSettings>(
    await apiFetch(`${API_URL}/api/orgs/${org}/water/settings`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  );
}

export const WATER_TABS = ["overview", "charts", "tanks", "meters", "settings"] as const;
export type WaterTab = (typeof WATER_TABS)[number];
