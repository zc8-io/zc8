import { useQuery } from "@tanstack/react-query";
import type { BuildingMetric } from "@zc8/types";
import { ChartGroup, ChartToolbar, GroupChart } from "@/components/charts/ChartGroup";
import { column, extentOf } from "@/components/charts/traces";
import type { Trace } from "@/components/charts/SignalChart";
import { historyQuery, type Overview } from "@/lib/buildings";
import { t } from "@/i18n";

// One metric over time for a place and everything inside it: a line per device (a room usually has
// one or two; a floor shows its rooms' sensors side by side).
const RANGES = [6, 24, 24 * 7] as const;
const MAX_LINES = 8;

export function History({ org, place, metric, hours, setHours, ov }: { org: string; place: string; metric: BuildingMetric; hours: number; setHours: (h: number) => void; ov: Overview }) {
  const type = metric.types[0]!;
  const { data, isLoading } = useQuery(historyQuery(org, place, type, hours));
  const series = (data ?? []).filter((s) => s.points.length).slice(0, MAX_LINES);
  const name = (id: string) => {
    const d = ov.devices.find((x) => x.id === id);
    const room = d && ov.places.find((s) => s.id === d.assetId);
    return d ? `${room && room.id !== place ? `${room.name} · ` : ""}${d.model.toUpperCase()} ${d.label}` : id.slice(0, 8);
  };
  const traces: Trace[] = series.map((s, i) => {
    const pts = [...s.points].sort((a, b) => a.t - b.t);
    return { label: name(s.deviceId), color: `var(--chart-${(i % 5) + 1})`, x: column(pts, (p) => p.t), y: column(pts, (p) => p.v) };
  });

  return (
    <div className="rounded-xl border bg-card p-3 shadow-xs">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">
          {t(`buildings.metrics.${metric.key as "temperature"}`)}
          {metric.unit && <span className="font-normal text-muted-foreground"> ({metric.unit})</span>}
        </h3>
        <div className="flex gap-1">
          {RANGES.map((h) => (
            <button key={h} type="button" onClick={() => setHours(h)} className={`rounded-md px-2 py-0.5 text-xs ${h === hours ? "bg-primary text-primary-foreground" : "hover:bg-muted"}`}>
              {h < 48 ? `${h} h` : `${h / 24} d`}
            </button>
          ))}
        </div>
      </div>
      {!traces.length ? (
        <p className="py-8 text-center text-sm text-muted-foreground">{isLoading ? "…" : t("buildings.noHistory")}</p>
      ) : (
        <ChartGroup full={extentOf(traces)} minSpan={10 * 60_000}>
          <ChartToolbar className="mb-1 justify-end" />
          <GroupChart traces={traces} time showX height={210} unit={metric.unit || undefined} />
          {traces.length > 1 && (
            <div className="mt-1 flex flex-wrap gap-3 text-[11px] text-muted-foreground">
              {traces.map((tr) => (
                <span key={tr.label} className="flex items-center gap-1">
                  <span className="h-0.5 w-3" style={{ background: tr.color, height: 3 }} />
                  {tr.label}
                </span>
              ))}
            </div>
          )}
        </ChartGroup>
      )}
    </div>
  );
}
