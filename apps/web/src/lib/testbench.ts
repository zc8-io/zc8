import { useEffect, useState } from "react";
import { queryOptions } from "@tanstack/react-query";
import { API_URL, apiFetch } from "./api";
import { withTeam } from "./team-search";

// Engine test bench API (apps/api/src/routes/testbench.ts; DECISIONS.md D38, an org app since D43).
export type Run = {
  id: string;
  benchId: string;
  engineId: string | null;
  name: string;
  procedure: string | null;
  status: "running" | "completed" | "aborted";
  startedAt: string;
  endedAt: string | null;
  source: "pc" | "manual";
  benchParams: Record<string, unknown>;
  ambient: Record<string, unknown>;
  notes: string | null;
};
export type Engine = { id: string; manufacturer: string; model: string; serial: string | null; description: string | null; assetId: string; team: string | undefined | null; canManage: boolean };
export type BenchDevice = { deviceId: string; role: "bench" | "can"; label: string | null; device: string };
export type Bench = { id: string; name: string; code: string | null; description: string | null; assetId: string; team: string | undefined | null; canManage: boolean; canRun: boolean; devices: BenchDevice[]; run: Run | null };
// One org app since D43: every bench is the org's, each usually run by a team; `team` (?team=) narrows
// the view to that team's grant. canCreate/owners: what the caller may add, and for whom.
export type Overview = {
  team: { id: string; slug: string } | null;
  canCreate: boolean;
  owners: { org: boolean; teams: { id: string; slug: string }[] };
  benches: Bench[];
  engines: Engine[];
  devices: { id: string; label: string }[];
};
export type Bucket = { t: number; min: number; mean: number; max: number; n: number };

async function json<T>(res: Response): Promise<T> {
  if (!res.ok) throw new Error(((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? `${res.status}`);
  return res.json() as Promise<T>;
}
// URL of one testbench API path, in a team's view when `team` is set.
const tbUrl = (org: string, team: string | undefined, path = "") => withTeam(`${API_URL}/api/orgs/${org}/testbench${path}`, team);

export const overviewQuery = (org: string, team: string | undefined) =>
  queryOptions({ queryKey: ["testbench", org, team], queryFn: async () => json<Overview>(await apiFetch(tbUrl(org, team))), refetchInterval: 30_000 });
export const runsQuery = (org: string, team: string | undefined, bench: string) =>
  queryOptions({ queryKey: ["testbench", org, team, "runs", bench], queryFn: async () => json<Run[]>(await apiFetch(tbUrl(org, team, `/runs?bench=${bench}`))) });
export const liveQuery = (org: string, team: string | undefined, bench: string) =>
  queryOptions({
    queryKey: ["testbench", org, team, "live", bench],
    queryFn: async () => json<{ devices: { deviceId: string; values: { type: string; v: number; t: number }[] }[] }>(await apiFetch(tbUrl(org, team, `/benches/${bench}/live`))),
    refetchInterval: 5_000,
  });
export const channelsQuery = (org: string, team: string | undefined, run: string) =>
  queryOptions({
    queryKey: ["testbench", org, team, "channels", run],
    queryFn: async () => json<{ from: string; to: string; devices: { deviceId: string; role: "bench" | "can"; label: string | null; channels: string[] }[] }>(await apiFetch(tbUrl(org, team, `/runs/${run}/channels`))),
  });
export const seriesQuery = (org: string, team: string | undefined, run: string, device: string, channel: string, win: { from: number; to: number } | null, refresh: number | false) =>
  queryOptions({
    queryKey: ["testbench", org, team, "series", run, device, channel, win?.from ?? 0, win?.to ?? 0],
    queryFn: async () => {
      const q = new URLSearchParams({ device, channel, points: "600" });
      if (win) {
        q.set("from", new Date(win.from).toISOString());
        q.set("to", new Date(win.to).toISOString());
      }
      return json<{ bucketMs: number; buckets: Bucket[] } | { unavailable: string }>(await apiFetch(tbUrl(org, team, `/runs/${run}/series?${q}`)));
    },
    refetchInterval: refresh,
  });

export async function tbCall<T = unknown>(org: string, team: string | undefined, method: string, path: string, body?: unknown): Promise<T> {
  return json<T>(
    await apiFetch(tbUrl(org, team, path), {
      method,
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
}

// "1 d 4 h 12 min" / "3 h 05 min" / "12 min 30 s"
export function fmtDuration(ms: number) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  if (d) return `${d} d ${h} h ${String(m).padStart(2, "0")} min`;
  if (h) return `${h} h ${String(m).padStart(2, "0")} min`;
  return `${m} min ${String(s % 60).padStart(2, "0")} s`;
}

// The current time as state, refreshed every `ms` (render stays pure; durations tick).
export function useNow(ms = 1000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(id);
  }, [ms]);
  return now;
}
