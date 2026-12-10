import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChartGroup, ChartToolbar, GroupChart } from "@/components/charts/ChartGroup";
import { useChartGroup } from "@/components/charts/group-context";
import { column, extentOf } from "@/components/charts/traces";
import type { Trace } from "@/components/charts/SignalChart";
import { useTeamSlice } from "@/lib/team-search";
import { Link } from "@tanstack/react-router";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Pie,
  PieChart,
  XAxis,
  YAxis,
} from "recharts";
import type { LucideIcon } from "lucide-react";
import { BellRing, ChartColumn, ChevronRight, CircleCheck, CircleAlert, Gauge, Building2, DollarSign, Zap, TrendingUp, TrendingDown } from "lucide-react";
import { ChartContainer, ChartTooltip, ChartTooltipContent, type ChartConfig } from "@/components/ui/chart";
import { SECTOR_COLORS, energySeriesQuery, money, num, type EnergyOverview, type QualityRow } from "@/lib/energy";
import { fmtDate, fmtNumber, fmtTime, locale, t } from "@/i18n";

// Building blocks of the Energy Center dashboard (features/energy/EnergyCenter.tsx).


export function Panel({ icon: Icon, title, aside, children, className = "" }: { icon: LucideIcon; title: string; aside?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={`flex min-w-0 flex-col rounded-xl border bg-card p-4 shadow-xs ${className}`}>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-sm font-semibold">
          <Icon className="size-4 text-primary" /> {title}
        </h2>
        {aside}
      </div>
      {children}
    </section>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="flex flex-1 items-center justify-center py-10 text-center text-sm text-muted-foreground">{children}</p>;
}

// Live clock + data freshness, top right of the dashboard.
export function StatusBar({ status }: { status: EnergyOverview["status"] }) {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), 30_000);
    return () => clearInterval(id);
  }, []);
  return (
    <div className="flex items-center gap-4 text-sm">
      <div className="text-right leading-tight">
        <div className="font-medium tabular-nums">{fmtDate(now)}</div>
        <div className="text-muted-foreground tabular-nums">{fmtTime(now, { hour: "2-digit", minute: "2-digit" })}</div>
      </div>
      <div className="flex items-center gap-2 rounded-full border bg-card px-3 py-1.5">
        <span className={`size-2.5 rounded-full ${status.online ? "animate-pulse bg-emerald-500" : "bg-muted-foreground/50"}`} />
        <span className="leading-tight">
          <span className="block text-xs font-medium">{status.online ? t("energy.online") : t("energy.offline")}</span>
          <span className="block text-[11px] text-muted-foreground">
            {status.lastReadingAt ? t("energy.lastReading", { time: fmtTime(status.lastReadingAt, { hour: "2-digit", minute: "2-digit" }) }) : t("energy.noReadings")}
          </span>
        </span>
      </div>
    </div>
  );
}

const KPI_TONES = {
  blue: "from-blue-600 to-blue-800",
  teal: "from-teal-600 to-emerald-800",
  slate: "from-slate-600 to-slate-800",
  violet: "from-violet-600 to-purple-800",
  green: "from-emerald-600 to-green-800",
} as const;

export function Kpi({
  tone,
  icon: Icon,
  label,
  value,
  unit,
  foot,
  progress,
  badge,
}: {
  tone: keyof typeof KPI_TONES;
  icon: LucideIcon;
  label: string;
  value: string;
  unit?: string;
  foot?: ReactNode;
  progress?: number | null;
  badge?: ReactNode;
}) {
  return (
    <div className={`relative flex min-h-36 flex-col justify-between overflow-hidden rounded-xl bg-gradient-to-br p-4 text-white shadow-sm ${KPI_TONES[tone]}`}>
      <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-white/85">
        <Icon className="size-5" /> {label}
      </div>
      <div className="mt-2 flex items-end justify-between gap-2">
        <div className="text-3xl font-bold tabular-nums tracking-tight">
          {value}
          {unit && <span className="ml-1 text-lg font-semibold text-white/85">{unit}</span>}
        </div>
        {badge}
      </div>
      <div className="mt-1 text-sm text-white/85">{foot}</div>
      {progress !== undefined && progress !== null && (
        <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-white/20">
          <div className={`h-full rounded-full ${progress > 1 ? "bg-red-400" : progress > 0.9 ? "bg-amber-300" : "bg-emerald-300"}`} style={{ width: `${Math.min(100, progress * 100)}%` }} />
        </div>
      )}
    </div>
  );
}

export function KpiRow({ data }: { data: EnergyOverview }) {
  const s = data.settings;
  const demand = data.now.demandKw;
  const pf = data.now.pf;
  const pfOk = pf !== null && pf >= s.pfTarget;
  return (
    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5">
      <Kpi tone="blue" icon={Zap} label={t("energy.kpi.power")} value={num(data.now.powerKw)} unit="kW" foot={t("energy.kpi.today", { kwh: num(data.now.todayKwh) })} />
      <Kpi
        tone="teal"
        icon={Gauge}
        label={t("energy.kpi.demand")}
        value={num(demand)}
        unit="kW"
        foot={s.contractedDemandKw && demand !== null ? t("energy.kpi.ofContract", { pct: num((demand / s.contractedDemandKw) * 100) }) : t("energy.kpi.last15")}
        progress={s.contractedDemandKw && demand !== null ? demand / s.contractedDemandKw : null}
      />
      <Kpi
        tone="slate"
        icon={TrendingUp}
        label={t("energy.kpi.contracted")}
        value={num(s.contractedDemandKw)}
        unit="kW"
        foot={s.contractedDemandKw ? t("energy.kpi.monthPeak", { kw: num(data.demand.monthMaxKw) }) : t("energy.kpi.setInSettings")}
        progress={s.contractedDemandKw && data.demand.monthMaxKw !== null ? data.demand.monthMaxKw / s.contractedDemandKw : null}
      />
      <Kpi
        tone="violet"
        icon={DollarSign}
        label={t("energy.kpi.costToday")}
        value={money(data.now.costToday, s.currency)}
        foot={s.tariff !== null ? t("energy.kpi.tariff", { tariff: money(s.tariff, s.currency) }) : t("energy.kpi.setInSettings")}
      />
      <Kpi
        tone="green"
        icon={CircleCheck}
        label={t("energy.kpi.pf")}
        value={num(pf, 2)}
        foot={pf === null ? t("energy.noReadings") : pfOk ? t("energy.kpi.pfOk") : t("energy.kpi.pfLow", { target: num(s.pfTarget, 2) })}
        badge={pf !== null && (pfOk ? <CircleCheck className="size-8 text-white" /> : <CircleAlert className="size-8 text-amber-200" />)}
      />
    </div>
  );
}

const DAY_MS = 86_400_000;
const dayMid = (d: string) => new Date(`${d}T12:00:00`).getTime();
const kwFmt = (v: number) => fmtNumber(v, { maximumFractionDigits: v >= 100 ? 0 : 1 });

// Daily kWh this month (bars) against the same days of last month (dashed) -- zoom/pan on the days.
export function ConsumptionChart({ data, height = 260 }: { data: EnergyOverview; height?: number }) {
  const traces = useMemo<Trace[]>(
    () => [
      { label: t("energy.consumptionKwh"), color: "var(--chart-1)", kind: "bars", width: DAY_MS, x: column(data.daily, (d) => dayMid(d.day)), y: column(data.daily, (d) => d.kwh) },
      { label: t("energy.previousMonth"), color: "var(--muted-foreground)", dash: true, x: column(data.daily, (d) => dayMid(d.day)), y: column(data.daily, (d) => d.prevKwh) },
    ],
    [data.daily],
  );
  return (
    <ChartGroup full={extentOf(traces)} minSpan={3 * DAY_MS}>
      <Panel icon={ChartColumn} title={t("energy.consumptionTitle")} className="h-full" aside={<ChartToolbar />}>
        {data.daily.every((d) => !d.kwh && !d.prevKwh) ? (
          <Empty>{t("energy.noConsumption")}</Empty>
        ) : (
          <GroupChart traces={traces} time showX height={height - 18} unit="kWh" yFormat={kwFmt} />
        )}
      </Panel>
    </ChartGroup>
  );
}

function Legend({ items }: { items: { color: string; label: string; dashed?: boolean }[] }) {
  return (
    <div className="mt-2 flex flex-wrap gap-4 text-xs text-muted-foreground">
      {items.map((i) => (
        <span key={i.label} className="flex items-center gap-1.5">
          <span className="h-0.5 w-4" style={{ background: i.dashed ? `repeating-linear-gradient(90deg, ${i.color} 0 4px, transparent 4px 7px)` : i.color, height: 3 }} />
          {i.label}
        </span>
      ))}
    </div>
  );
}

// The day's highest 15-minute demand, this month, against the contracted demand.
export function DemandChart({ data, height = 260 }: { data: EnergyOverview; height?: number }) {
  const contract = data.settings.contractedDemandKw;
  const traces = useMemo<Trace[]>(
    () => [{ label: t("energy.measuredDemand"), color: "var(--chart-1)", x: column(data.demand.daily, (d) => dayMid(d.day)), y: column(data.demand.daily, (d) => d.maxKw) }],
    [data.demand.daily],
  );
  const refs = useMemo(() => (contract ? [{ y: contract, color: "var(--destructive)", label: `${num(contract)} kW` }] : []), [contract]);
  return (
    <ChartGroup full={extentOf(traces)} minSpan={3 * DAY_MS}>
      <Panel icon={TrendingUp} title={t("energy.maxDemandTitle")} className="h-full" aside={<ChartToolbar />}>
        {data.demand.daily.every((r) => r.maxKw === null) ? (
          <Empty>{t("energy.noDemand")}</Empty>
        ) : (
          <GroupChart traces={traces} time showX height={height - 18} unit="kW" yFormat={kwFmt} refLines={refs} zeroLine />
        )}
        <Legend
          items={[
            { color: "var(--chart-1)", label: t("energy.measuredDemand") },
            ...(contract ? [{ color: "var(--destructive)", label: t("energy.contractedLine", { kw: num(contract) }), dashed: true }] : []),
          ]}
        />
      </Panel>
    </ChartGroup>
  );
}

// Today's demand per 15-minute interval. Zooming in re-asks the server for the visible window at a
// finer resolution (down to 1-minute total power, DECISIONS.md D47) -- the detail replaces the
// 15-minute line inside that window.
export function DemandTodayChart({ data, org, assets = [] }: { data: EnergyOverview; org?: string; assets?: string[] }) {
  const contract = data.settings.contractedDemandKw;
  const today = data.demand.today;
  const base = useMemo<Trace>(() => ({ label: t("energy.demand15"), color: "var(--chart-1)", kind: "area", x: column(today, (p) => p.t), y: column(today, (p) => p.kw) }), [today]);
  const full = useMemo<[number, number]>(() => {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    return [Math.min(start.getTime(), base.x[0] ?? Infinity), Math.max(Date.now(), (base.x.at(-1) ?? 0) + 15 * 60_000)];
  }, [base]);
  const refs = useMemo(() => (contract ? [{ y: contract, color: "var(--destructive)", label: `${num(contract)} kW` }] : []), [contract]);
  return (
    <ChartGroup full={full} minSpan={10 * 60_000}>
      <Panel icon={Gauge} title={t("energy.demandToday")} aside={<ChartToolbar />}>
        {today.length === 0 ? <Empty>{t("energy.noDemand")}</Empty> : <DemandTodayBody base={base} org={org} assets={assets} refs={refs} />}
        <p className="mt-2 text-xs text-muted-foreground">{t("energy.demandHelp")}</p>
      </Panel>
    </ChartGroup>
  );
}

function DemandTodayBody({ base, org, assets, refs }: { base: Trace; org?: string; assets: string[]; refs: { y: number; color: string; label?: string }[] }) {
  const g = useChartGroup();
  const team = useTeamSlice();
  // Finer data only when zoomed to a few hours: the 15-minute line already covers a whole day.
  const want = !!org && g.zoomed && g.settled[1] - g.settled[0] <= 6 * 3_600_000;
  const detail = useQuery({ ...energySeriesQuery(org ?? "", assets, team, g.settled[0], g.settled[1], 400), enabled: want });
  const traces = useMemo<Trace[]>(() => {
    const pts = want ? (detail.data?.points ?? []) : [];
    if (!pts.length) return [base];
    return [
      { ...base, color: "var(--muted-foreground)", kind: "line", dash: true },
      { label: t("energy.powerDetail"), color: "var(--chart-1)", kind: "area", x: column(pts, (p) => p.t), y: column(pts, (p) => p.kw) },
    ];
  }, [base, want, detail.data]);
  return (
    <>
      <GroupChart traces={traces} time showX height={270} unit="kW" yFormat={kwFmt} refLines={refs} />
      {want && detail.data && <p className="text-right text-[11px] text-muted-foreground">{t("chart.detail", { s: detail.data.bucketSec >= 60 ? `${detail.data.bucketSec / 60} min` : `${detail.data.bucketSec} s` })}</p>}
    </>
  );
}

export function SectorsDonut({ data, big = false }: { data: EnergyOverview; big?: boolean }) {
  const total = data.sectors.reduce((a, s) => a + s.kwh, 0);
  const rows = data.sectors.map((s, i) => ({ ...s, name: s.name === "__other__" ? t("energy.others") : s.name, color: SECTOR_COLORS[i % SECTOR_COLORS.length]! }));
  const config = Object.fromEntries(rows.map((r) => [r.name, { label: r.name, color: r.color }])) satisfies ChartConfig;
  return (
    <Panel icon={Building2} title={t("energy.sectorsTitle")} className="h-full">
      {rows.length === 0 ? (
        <Empty>{t("energy.noConsumption")}</Empty>
      ) : (
        <div className={`grid items-center gap-4 ${big ? "md:grid-cols-2" : "2xl:grid-cols-2"}`}>
          <ChartContainer config={config} className={`relative mx-auto aspect-square w-full ${big ? "max-w-80" : "max-w-52"}`}>
            <PieChart>
              <ChartTooltip content={<ChartTooltipContent hideLabel nameKey="name" />} />
              <Pie data={rows} dataKey="kwh" nameKey="name" innerRadius="62%" outerRadius="95%" strokeWidth={2} stroke="var(--card)">
                {rows.map((r) => (
                  <Cell key={r.name} fill={r.color} />
                ))}
              </Pie>
              <text x="50%" y="46%" textAnchor="middle" className="fill-muted-foreground text-[11px]">
                {t("energy.monthTotal")}
              </text>
              <text x="50%" y="57%" textAnchor="middle" className="fill-foreground text-sm font-bold">
                {num(total)} kWh
              </text>
            </PieChart>
          </ChartContainer>
          <ul className="space-y-1.5 text-sm">
            {rows.map((r) => (
              <li key={r.name} className="flex items-center gap-2">
                <span className="size-3 shrink-0 rounded-full" style={{ background: r.color }} />
                <span className="min-w-0 flex-1 truncate">{r.name}</span>
                <span className="tabular-nums">{num(r.kwh)}</span>
                <span className="w-12 text-right tabular-nums text-muted-foreground">{num(r.pct, 1)}%</span>
                {big && data.settings.tariff !== null && <span className="w-24 text-right tabular-nums">{money(r.kwh * data.settings.tariff, data.settings.currency)}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}
    </Panel>
  );
}

export function QualityTable({ rows }: { rows: QualityRow[] }) {
  return (
    <Panel icon={Zap} title={t("energy.qualityTitle")} className="h-full">
      {rows.length === 0 ? (
        <Empty>{t("energy.noReadings")}</Empty>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b text-left text-xs uppercase text-muted-foreground">
                <th className="py-2 pr-2 font-medium">{t("energy.quantity")}</th>
                <th className="py-2 text-right font-medium">L1</th>
                <th className="py-2 text-right font-medium">L2</th>
                <th className="py-2 text-right font-medium">L3</th>
                <th className="py-2 text-right font-medium">{t("energy.totalAvg")}</th>
                <th className="py-2 pl-3 text-right font-medium">{t("energy.unit")}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const d = r.key === "pf" ? 2 : r.key === "frequency" ? 2 : 1;
                return (
                  <tr key={r.key} className="border-b last:border-0">
                    <td className="py-1.5 pr-2">{t(`energy.q.${r.key}` as Parameters<typeof t>[0])}</td>
                    <td className="py-1.5 text-right tabular-nums">{num(r.l1, d)}</td>
                    <td className="py-1.5 text-right tabular-nums">{num(r.l2, d)}</td>
                    <td className="py-1.5 text-right tabular-nums">{num(r.l3, d)}</td>
                    <td className="py-1.5 text-right font-medium tabular-nums">{num(r.total, d)}</td>
                    <td className="py-1.5 pl-3 text-right text-muted-foreground">{r.unit || "—"}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}

export function CostPanel({ data, org }: { data: EnergyOverview; org: string }) {
  const c = data.cost;
  const cur = data.settings.currency;
  const change = c.projectedKwh !== null && c.prevMonthKwh > 0 ? ((c.projectedKwh - c.prevMonthKwh) / c.prevMonthKwh) * 100 : null;
  const config = { cost: { label: t("energy.cost"), color: "var(--chart-2)" }, kwh: { label: "kWh", color: "var(--chart-2)" } } satisfies ChartConfig;
  const showCost = data.settings.tariff !== null;
  const rows = c.months.map((m) => ({ ...m, label: new Date(`${m.month}-15T12:00:00`).toLocaleDateString(locale, { month: "short" }) }));
  return (
    <Panel
      icon={DollarSign}
      title={t("energy.costTitle")}
      className="h-full"
      aside={
        <Link to="/$org/reports" params={{ org }} className="flex items-center gap-1 text-xs text-primary hover:underline">
          {t("energy.statement")} <ChevronRight className="size-3" />
        </Link>
      }
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="rounded-lg border p-3">
          <div className="text-xs text-muted-foreground">{t("energy.monthEstimate")}</div>
          <div className="text-2xl font-bold tabular-nums">{showCost ? money(c.projectedCost, cur) : `${num(c.projectedKwh)} kWh`}</div>
          <div className="mt-2 text-xs text-muted-foreground">{t("energy.previousMonthCost")}</div>
          <div className="flex items-baseline gap-2">
            <span className="font-semibold tabular-nums">{showCost ? money(c.prevMonthCost, cur) : `${num(c.prevMonthKwh)} kWh`}</span>
            {change !== null && (
              <span className={`flex items-center gap-0.5 text-xs font-medium ${change > 0 ? "text-destructive" : "text-emerald-600 dark:text-emerald-400"}`}>
                {change > 0 ? <TrendingUp className="size-3" /> : <TrendingDown className="size-3" />}
                {change > 0 ? "+" : ""}
                {num(change, 1)}%
              </span>
            )}
          </div>
        </div>
        <div className="grid gap-3">
          <div className="rounded-lg border p-3">
            <div className="text-xs text-muted-foreground">{t("energy.avgTariff")}</div>
            <div className="font-semibold tabular-nums">{data.settings.tariff !== null ? `${money(data.settings.tariff, cur)}/kWh` : "—"}</div>
          </div>
          <div className="rounded-lg border p-3">
            <div className="text-xs text-muted-foreground">{t("energy.monthConsumption")}</div>
            <div className="font-semibold tabular-nums">{num(c.monthKwh)} kWh</div>
          </div>
        </div>
      </div>
      <div className="mt-3 text-xs font-medium text-muted-foreground">{showCost ? t("energy.costEvolution") : t("energy.kwhEvolution")}</div>
      <ChartContainer config={config} className="aspect-auto h-36 w-full">
        <BarChart data={rows} margin={{ left: 0, right: 4, top: 8 }}>
          <CartesianGrid vertical={false} />
          <XAxis dataKey="label" tickLine={false} axisLine={false} fontSize={11} />
          <YAxis width={48} tickLine={false} axisLine={false} fontSize={11} tickFormatter={(v: number) => fmtNumber(v, { notation: "compact" })} />
          <ChartTooltip content={<ChartTooltipContent />} />
          <Bar dataKey={showCost ? "cost" : "kwh"} fill={showCost ? "var(--color-cost)" : "var(--color-kwh)"} radius={[3, 3, 0, 0]} />
        </BarChart>
      </ChartContainer>
    </Panel>
  );
}

const SEV_DOT = { critical: "bg-destructive", warning: "bg-amber-500", info: "bg-sky-500" } as const;

export function AlarmsPanel({ data, org, hasAlerts }: { data: EnergyOverview; org: string; hasAlerts: boolean }) {
  const open = data.alerts.filter((a) => !a.resolvedAt).length;
  return (
    <Panel
      icon={BellRing}
      title={t("energy.alarmsTitle")}
      className="h-full"
      aside={open > 0 ? <span className="rounded-full bg-destructive px-2 py-0.5 text-xs font-semibold text-white">{open}</span> : undefined}
    >
      {data.alerts.length === 0 ? (
        <Empty>{hasAlerts ? t("energy.noAlarms") : t("energy.alertsNotInstalled")}</Empty>
      ) : (
        <ul className="flex-1 divide-y text-sm">
          {data.alerts.map((a) => (
            <li key={a.id} className="flex items-start gap-2 py-2">
              <span className={`mt-1.5 size-2.5 shrink-0 rounded-full ${SEV_DOT[a.severity]}`} />
              <span className="min-w-0 flex-1">
                <span className="line-clamp-2">{a.message}</span>
                <span className="text-xs text-muted-foreground">
                  {fmtDate(a.startedAt, { day: "2-digit", month: "2-digit" })} {fmtTime(a.startedAt, { hour: "2-digit", minute: "2-digit" })} ·{" "}
                  {a.resolvedAt ? t("energy.resolved") : t(`alerts.severity.${a.severity}`)}
                </span>
              </span>
            </li>
          ))}
        </ul>
      )}
      {hasAlerts && (
        <Link to="/$org/alerts" params={{ org }} search={{ tab: "history" }} className="mt-3 flex items-center justify-center gap-1 rounded-lg border px-3 py-2 text-sm hover:bg-muted">
          {t("energy.allAlarms")} <ChevronRight className="size-4" />
        </Link>
      )}
    </Panel>
  );
}
