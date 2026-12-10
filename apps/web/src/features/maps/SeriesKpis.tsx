import { Bar, BarChart, CartesianGrid, XAxis, YAxis } from "recharts";
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from "@/components/ui/chart";
import { computeStats, hourlyConsumption } from "@zc8/assets/metrics";
import { metricFor } from "./metrics";
import type { SensorSeries } from "@zc8/assets/types";
import { cn } from "@/lib/utils";
import { CHART_DARK, GLASS_CARD, GRID_STROKE, TOOLTIP_DARK } from "./glass";
import { fmtDateTime, fmtNumber, fmtTime, t } from "@/i18n";

function Stat({ label, value, digits, unit }: {
  label: string; value: number; digits: number; unit: string;
}) {
  return (
    <div className="rounded-lg border border-white/70 bg-[#E5F0F8]/80 p-2">
      <p className="text-[11px] uppercase tracking-wide text-slate-600">{label}</p>
      <p className="text-base font-bold text-slate-900">
        {fmtNumber(value, { maximumFractionDigits: digits })}{" "}
        <span className="text-xs font-normal text-slate-600">{unit}</span>
      </p>
    </div>
  );
}

function KpiCard({ series }: { series: SensorSeries }) {
  const m = metricFor(series.sensorType);
  const stats = computeStats(series.points);
  const cumulative = m.mode === "cumulative";
  const hourly = cumulative ? hourlyConsumption(series.points) : [];
  const config = { value: { label: t("maps.perHour", { unit: m.unit }), color: m.color } } satisfies ChartConfig;

  return (
    <section className={GLASS_CARD}>
      <h3 className="mb-2 text-sm font-semibold text-slate-900">{m.label}</h3>
      {!stats ? (
        <p className="py-4 text-center text-xs italic text-slate-600">{t("maps.noData")}</p>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-2">
            {cumulative ? (
              <>
                <Stat label={t("maps.stat.period")} value={stats.delta} digits={m.digits} unit={m.unit} />
                <Stat label={t("maps.stat.counter")} value={stats.latest.v} digits={m.digits} unit={m.unit} />
              </>
            ) : (
              <>
                <Stat label={t("maps.stat.current")} value={stats.latest.v} digits={m.digits} unit={m.unit} />
                <Stat label={t("maps.stat.avg")} value={stats.avg} digits={m.digits} unit={m.unit} />
                <Stat label={t("maps.stat.min")} value={stats.min} digits={m.digits} unit={m.unit} />
                <Stat label={t("maps.stat.max")} value={stats.max} digits={m.digits} unit={m.unit} />
              </>
            )}
          </div>
          <p className="mt-2 text-[11px] text-slate-600">
            {t("maps.lastReading")}: {fmtDateTime(stats.latest.t)}
          </p>
          {cumulative && hourly.length > 0 && (
            <ChartContainer config={config} className={cn("aspect-auto mt-2 h-32 w-full", CHART_DARK)}>
              <BarChart data={hourly}>
                <CartesianGrid vertical={false} stroke={GRID_STROKE} />
                <XAxis dataKey="hour" axisLine={false} tickMargin={6} minTickGap={24}
                  tickFormatter={(v: number) => fmtTime(v, { hour: "2-digit" })} />
                <YAxis width={40} />
                <ChartTooltip cursor={false} content={<ChartTooltipContent hideLabel className={TOOLTIP_DARK} />} />
                <Bar dataKey="value" fill="var(--color-value)" radius={3} />
              </BarChart>
            </ChartContainer>
          )}
        </>
      )}
    </section>
  );
}

/** Painel direito: indicadores e consumo por hora. Cumulativos primeiro. */
export function SeriesKpis({ series, loading, error }: { series: SensorSeries[] | null; loading: boolean; error: boolean }) {
  const ordered = [...(series ?? [])].sort(
    (a, b) =>
      Number(metricFor(b.sensorType).mode === "cumulative") -
      Number(metricFor(a.sensorType).mode === "cumulative")
  );
  return (
    <div className="space-y-3 p-4">
      <h2 className="text-sm font-semibold uppercase tracking-[0.14em] text-sky-50 drop-shadow-sm">{t("maps.indicators")}</h2>
      {!loading && (error || ordered.length === 0) && (
        <p className="rounded-lg border border-white/65 bg-[#F0F7FC]/85 p-3 text-center text-xs italic text-slate-600">
          {error ? t("maps.loadError") : t("maps.nothingToShow")}
        </p>
      )}
      {loading
        ? [0, 1].map((i) => <div key={i} className="h-40 animate-pulse rounded-xl bg-slate-200/80" />)
        : ordered.map((s) => <KpiCard key={s.sensorId} series={s} />)}
    </div>
  );
}
