import { useMemo } from "react";
import { API_URL } from "@/lib/api";
import { ChartGroup, ChartToolbar, GroupChart } from "@/components/charts/ChartGroup";
import { column, extentOf } from "@/components/charts/traces";
import type { Trace } from "@/components/charts/SignalChart";
import { dashboardsFromTypes, dashboardsOf, metricFor } from "./metrics";
import { QUERY, type MapAsset, type SensorSeries } from "@zc8/assets/types";
import { cn } from "@/lib/utils";
import { byBreakpoint, useBreakpoint } from "@/lib/breakpoint";
import { GLASS_CARD } from "./glass";
import { t } from "@/i18n";

// One sensor reading per chart, all on one time axis: zoom, pan or hover any of them and the
// others follow (components/charts, DECISIONS.md D47).
function LineCard({ series }: { series: SensorSeries }) {
  const m = metricFor(series.sensorType);
  const bp = useBreakpoint();
  const traces = useMemo<Trace[]>(() => {
    const pts = [...series.points].sort((a, b) => a.t - b.t);
    return [{ label: m.label, color: m.color, kind: "area", x: column(pts, (p) => p.t), y: column(pts, (p) => p.v) }];
  }, [series.points, m.label, m.color]);
  return (
    // Light glass card in both themes: the chart's ink is set here, not by the page theme.
    <section className={cn(GLASS_CARD, "[--border:#e2e8f0] [--foreground:#0f172a] [--muted-foreground:#475569]")}>
      {series.points.length === 0 ? (
        <>
          <h3 className="text-sm font-semibold text-slate-900">
            {m.label} {m.unit && <span className="font-normal text-slate-600">({m.unit})</span>}
          </h3>
          <p className="py-8 text-center text-xs italic text-slate-600">{t("maps.noReadings")}</p>
        </>
      ) : (
        <GroupChart traces={traces} title={m.label} unit={m.unit || undefined} time showX height={byBreakpoint(bp, { base: 150, xl: 170, "2xl": 210 })} />
      )}
    </section>
  );
}

interface Props {
  asset: MapAsset;
  siblings: MapAsset[];
  placeName: string;
  series: SensorSeries[] | null;
  loading: boolean;
  error: boolean;
  truncated: boolean;
  requests: string[];
  via?: "assetId" | "sensorId";
  onSelectAsset: (id: string) => void;
  onClose: () => void;
}

/** Nome da aba: o que o dashboard mostra; se houver repetidos, acrescenta o nome. */
function tabLabel(a: MapAsset, siblings: MapAsset[], placeName: string) {
  const base = dashboardsOf(a).join(" + ") || a.name;
  const dup = siblings.filter((s) => dashboardsOf(s).join("+") === dashboardsOf(a).join("+")).length > 1;
  return dup ? a.name.replace(`${placeName} - `, "") : base;
}

const NOTICE = "rounded-lg border p-2 text-xs backdrop-blur-sm";

/** Painel esquerdo: séries temporais (tensão, corrente, FP, nível, bateria...). */
export function SeriesCharts(p: Props) {
  const lines = (p.series ?? []).filter((s) => metricFor(s.sensorType).mode === "level");
  const full = useMemo(() => extentOf(lines.map((s) => ({ label: "", color: "", x: Float64Array.from(s.points.map((q) => q.t)).sort(), y: new Float64Array() }))), [lines]);

  return (
    <div className="space-y-3 p-4">
      <header className="flex items-start justify-between gap-2">
        <div>
          <h2 className="text-lg font-semibold tracking-tight text-white drop-shadow-sm">
            {p.siblings.length > 1 ? p.placeName : p.asset.name}
          </h2>
          <p className="text-xs text-sky-100/90">
            {t("maps.dashboards")}:{" "}
            {dashboardsFromTypes(
              p.series?.length
                ? p.series.filter((s) => s.points.length > 0).map((s) => s.sensorType)
                : p.asset.sensors.map((s) => s.type)
            ).join(" · ") || "—"}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <a
            href={`${API_URL}/api/maps/export/${p.asset.id}`}
            download
            title={t("maps.exportCsv")}
            className="inline-flex h-9 items-center gap-1 rounded-full border border-slate-300 bg-slate-900 px-3 text-xs font-medium text-white shadow-sm transition hover:bg-blue-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2"
          >
            ⭳ CSV
          </a>
          <button onClick={p.onClose} aria-label={t("maps.closePanel")}
            className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-slate-300 bg-slate-900 text-2xl leading-none text-white shadow-sm transition hover:bg-blue-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2">×</button>
        </div>
      </header>

      {p.siblings.length > 1 && (
        <div className="flex flex-wrap gap-1.5">
          {p.siblings.map((a) => (
            <button key={a.id} onClick={() => p.onSelectAsset(a.id)}
              className={cn("rounded-full border px-2.5 py-1 text-xs transition",
                a.id === p.asset.id
                  ? "border-blue-700 bg-blue-700 text-white"
                  : "border-sky-100/25 bg-slate-950/25 text-sky-50 hover:bg-sky-100/15")}>
              {tabLabel(a, p.siblings, p.placeName)}
            </button>
          ))}
        </div>
      )}

      <p className="text-xs text-sky-100/90">
        {t("maps.window", { hours: QUERY.intervalMinutes / 60, minutes: QUERY.intervalMinutes, limit: QUERY.limit })}
      </p>

      {p.asset.provisional && (
        <p className={cn(NOTICE, "border-slate-200/80 bg-[#E7F1F9]/90 text-slate-700")}>
          📍 {t("maps.provisionalHelp")}{" "}
          <code>lib/assets/locations.ts</code>:
          <br />
          <code className="break-all text-[11px]">&quot;{p.asset.id}&quot;: {"{ lat: , lng:  }"}</code>
        </p>
      )}

      {p.error && (
        <p className={cn(NOTICE, "border-amber-200 bg-amber-50 text-amber-900")}>
          {t("maps.iotError")}
        </p>
      )}
      {p.truncated && (
        <p className={cn(NOTICE, "border-blue-200 bg-blue-50 text-blue-900")}>
          {t("maps.truncated", { limit: QUERY.limit })}
        </p>
      )}

      {!p.loading && !p.error && p.series && p.series.length === 0 && (
        <div className="rounded-xl border border-dashed border-white/55 bg-[#F0F7FC]/85 p-4 text-sm text-slate-700 shadow-sm backdrop-blur-[2px]">
          <p className="font-medium text-slate-900">{t("maps.noApiReadings")}</p>
          <p className="mt-1 text-xs">
            {t("maps.noApiReadingsHelp", { hours: QUERY.intervalMinutes / 60 })}
          </p>
          <ul className="mt-2 space-y-1 text-xs">
            {p.requests.map((u) => (
              <li key={u}>
                <a href={u} target="_blank" rel="noreferrer" className="break-all text-blue-600 underline">
                  {u.includes("assetId") ? t("maps.queryByAsset") : t("maps.queryBySensor")}
                </a>
              </li>
            ))}
          </ul>
        </div>
      )}

      {p.loading ? (
        [0, 1].map((i) => <div key={i} className="h-44 animate-pulse rounded-xl bg-slate-200/80" />)
      ) : lines.length > 0 ? (
        <ChartGroup full={full} minSpan={2 * 60_000}>
          <ChartToolbar className="justify-end [&_button]:bg-white/90 [&_span]:bg-white/90" />
          {lines.map((s) => <LineCard key={s.sensorId} series={s} />)}
        </ChartGroup>
      ) : null}

      {p.via && !p.loading && p.series && p.series.length > 0 && (
        <p className="pt-1 text-center text-[11px] text-sky-100/75">via {p.via}</p>
      )}
    </div>
  );
}
