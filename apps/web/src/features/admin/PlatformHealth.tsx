import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChartGroup, ChartToolbar, GroupChart } from "@/components/charts/ChartGroup";
import { extentOf } from "@/components/charts/traces";
import type { Trace } from "@/components/charts/SignalChart";
import { API_URL, apiFetch } from "@/lib/api";
import { cn } from "@/lib/utils";
import { fmtDateTime, t, type MessageKey } from "@/i18n";

// Platform health (DECISIONS.md D52): what Prometheus scrapes (up/down, versions) and the curated
// charts apps/api queries for us (src/routes/platform-health.ts -- a fixed list, never PromQL from
// the browser). Deep exploration and alert silences live in Grafana.

type Series = { name: string; points: [number, number][] };
type Health =
  | { configured: false }
  | { configured: true; error: string }
  | {
      configured: true;
      at: number;
      targets: { job: string; instance: string; up: boolean; version: string | null }[];
      series: Record<string, { unit: string; group: string; series: Series[]; error?: string }>;
    };

const RANGES = ["1h", "6h", "24h", "7d"] as const;
const GROUPS = ["api", "pipeline", "nats", "resources"] as const;
const PALETTE = ["#0284c7", "#16a34a", "#d97706", "#9333ea", "#dc2626", "#0d9488", "#ca8a04", "#db2777"];

export function PlatformHealth() {
  const [range, setRange] = useState<(typeof RANGES)[number]>("6h");
  const q = useQuery({
    queryKey: ["platform-health", range],
    refetchInterval: 60_000,
    queryFn: async () => (await (await apiFetch(`${API_URL}/api/platform/health?range=${range}`)).json()) as Health,
  });
  const d = q.data;
  if (!d) return <p className="text-sm text-muted-foreground">{q.error ? (q.error as Error).message : t("common.loading")}</p>;
  if (!d.configured) return <p className="max-w-2xl rounded-xl border border-dashed p-6 text-sm text-muted-foreground">{t("health.notConfigured")}</p>;
  if ("error" in d) return <p className="text-sm text-destructive">{d.error}</p>;
  const down = d.targets.filter((x) => !x.up);
  const traces = (k: string): Trace[] =>
    (d.series[k]?.series ?? []).map((s, i) => ({ label: s.name, color: PALETTE[i % PALETTE.length]!, x: Float64Array.from(s.points.map((p) => p[0])), y: Float64Array.from(s.points.map((p) => p[1])) }));
  const all = Object.keys(d.series).flatMap(traces);
  const full = all.length ? extentOf(all) : ([d.at - 3600_000, d.at] as [number, number]);
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center gap-3">
        <span className={cn("rounded-full px-3 py-1 text-sm font-medium", down.length ? "bg-destructive/15 text-destructive" : "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400")}>
          {down.length ? t("health.down", { n: down.length }) : t("health.allUp", { n: d.targets.length })}
        </span>
        <span className="text-xs text-muted-foreground">{fmtDateTime(d.at)}</span>
        <nav className="ml-auto flex gap-1 rounded-lg border p-1">
          {RANGES.map((r) => (
            <button key={r} type="button" onClick={() => setRange(r)} className={cn("rounded-md px-2.5 py-0.5 text-sm", r === range ? "bg-primary text-primary-foreground" : "hover:bg-muted")}>
              {r}
            </button>
          ))}
        </nav>
      </div>
      <div className="overflow-x-auto rounded-xl border">
        <table className="w-full text-sm">
          <thead className="bg-muted/50 text-left text-xs text-muted-foreground">
            <tr>
              <th className="px-3 py-2 font-medium">{t("health.service")}</th>
              <th className="px-3 py-2 font-medium">{t("health.instance")}</th>
              <th className="px-3 py-2 font-medium">{t("health.version")}</th>
              <th className="px-3 py-2 font-medium">{t("health.state")}</th>
            </tr>
          </thead>
          <tbody>
            {d.targets.map((x) => (
              <tr key={`${x.job}-${x.instance}`} className="border-t">
                <td className="px-3 py-1.5 font-medium">{x.job}</td>
                <td className="px-3 py-1.5 text-muted-foreground">{x.instance}</td>
                <td className="px-3 py-1.5 text-muted-foreground">{x.version ?? "—"}</td>
                <td className="px-3 py-1.5">
                  <span className={cn("inline-flex items-center gap-1.5", x.up ? "text-emerald-700 dark:text-emerald-400" : "text-destructive")}>
                    <span className={cn("size-2 rounded-full", x.up ? "bg-emerald-500" : "bg-destructive")} />
                    {x.up ? t("health.up") : t("health.downOne")}
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <ChartGroup full={full} minSpan={5 * 60_000}>
        <ChartToolbar />
        {GROUPS.map((g) => (
          <section key={g} className="space-y-2">
            <h3 className="font-semibold">{t(`health.group.${g}`)}</h3>
            <div className="grid gap-3 xl:grid-cols-2">
              {Object.entries(d.series)
                .filter(([, v]) => v.group === g)
                .map(([k, v]) => (
                  <div key={k} className="rounded-xl border bg-card p-3 shadow-xs">
                    <GroupChart title={t(`health.chart.${k}` as MessageKey)} unit={v.unit} traces={traces(k)} time showX height={140} />
                    {v.error && <p className="text-xs text-destructive">{v.error}</p>}
                    {!v.error && !v.series.length && <p className="text-xs text-muted-foreground">{t("health.noData")}</p>}
                    <ul className="mt-1 flex flex-wrap gap-x-3 text-xs text-muted-foreground">
                      {traces(k).map((tr) => (
                        <li key={tr.label} className="flex items-center gap-1">
                          <span className="inline-block h-0.5 w-3" style={{ background: tr.color }} />
                          {tr.label}
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}
            </div>
          </section>
        ))}
      </ChartGroup>
      <p className="text-xs text-muted-foreground">{t("health.grafana")}</p>
    </div>
  );
}
