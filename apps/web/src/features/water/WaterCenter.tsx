import { useContext, useMemo, useState } from "react";
import { useTeamSlice } from "@/lib/team-search";
import { appViewQuery } from "@/lib/app-view";
import { TeamViewBar } from "@/components/TeamViewBar";
import { Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Cell, Pie, PieChart } from "recharts";
import { Activity, Building2, ChartColumn, ChartLine, Container, Droplets, Gauge, LayoutDashboard, Settings, TriangleAlert, Waves, WifiOff } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ChartContainer, ChartTooltip, ChartTooltipContent, type ChartConfig } from "@/components/ui/chart";
import { AssetFilter } from "@/components/dashboard/AssetFilter";
import { SECTOR_COLORS, money, num } from "@/lib/energy";
import { useLivePulse } from "@/lib/live-pulse";
import { ChartGroup, ChartToolbar, GroupChart } from "@/components/charts/ChartGroup";
import { Ctx as GroupCtx } from "@/components/charts/group-context";
import { column, extentOf } from "@/components/charts/traces";
import type { Trace } from "@/components/charts/SignalChart";
import { WATER_TABS, saveWaterSettings, useWaterData, waterAssetsQuery, type Tank, type WaterOverview, type WaterTab } from "@/lib/water";
import { PartState, type Part } from "@/components/dashboard/PartState";
import { fmtDateTime, fmtTime, t } from "@/i18n";
import { Empty, Kpi, Panel } from "@/features/energy/widgets";
import { ChartsBoard } from "@/components/charts/ChartsBoard";

// Water Center (/{org}/water; DECISIONS.md D24): consumption by asset from hydrometers, tank
// levels, and hydrometer management. Data: apps/api/src/water/overview.ts, in two parts (live +
// closed days kept in the browser, lib/water.ts useWaterData): the page waits only for live.

const TAB_ICON: Record<WaterTab, LucideIcon> = { overview: LayoutDashboard, charts: ChartLine, tanks: Container, meters: Gauge, settings: Settings };

const LIVE_KEY = (org: string) => ["water", org, "live"];

export function WaterCenter({ org, tab: wanted }: { org: string; tab?: WaterTab }) {
  const tab = wanted ?? "overview";
  const [assets, setAssets] = useState<string[]>([]);
  const team = useTeamSlice();
  const { data, live, days } = useWaterData(org, assets, team);
  // A hydrometer or tank reported (NATS): refetch the live part.
  useLivePulse(org, useMemo(() => (live.data ? [...live.data.meters, ...live.data.tanks].map((u) => u.deviceId) : undefined), [live.data]), LIVE_KEY(org));
  const { data: assetOptions = [] } = useQuery(waterAssetsQuery(org, team));
  // Settings: org owners/admins and teams that manage the app (D43) -- the API decides.
  const { data: view } = useQuery(appViewQuery(org, "water", team));
  const canAdmin = !!view?.features.settings;
  const queryClient = useQueryClient();

  return (
    <main className="mx-auto w-full max-w-[1600px] p-4 md:p-6 2xl:max-w-none 2xl:px-8">
      <header className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <span className="flex size-11 items-center justify-center rounded-xl bg-sky-600 text-white">
            <Droplets className="size-6" />
          </span>
          <div>
            <h1 className="flex items-center gap-2 text-xl font-bold leading-tight">
              {t("apps.water")}
            </h1>
            <p className="text-sm text-muted-foreground">{t("water.tagline")}</p>
          </div>
        </div>
        <AssetFilter options={assetOptions.map((a) => ({ id: a.id, name: a.name, count: a.units }))} value={assets} onChange={setAssets} />
      </header>
      <TeamViewBar org={org} app="water" team={team} devices={data ? [...data.meters, ...data.tanks].map((u) => u.deviceId) : undefined} reportTemplate="water" />

      <nav className="mb-5 flex flex-wrap gap-1 border-b" role="tablist">
        {WATER_TABS.filter((k) => k !== "settings" || canAdmin).map((k) => {
          const Icon = TAB_ICON[k];
          return (
            <Link
              key={k}
              to="/$org/water"
              params={{ org }}
              search={(s) => ({ ...s, tab: k })}
              role="tab"
              aria-selected={tab === k}
              className={`-mb-px flex items-center gap-1.5 border-b-2 px-3 py-2 text-sm font-medium transition-colors ${
                tab === k ? "border-primary text-foreground" : "border-transparent text-muted-foreground hover:text-foreground"
              }`}
            >
              <Icon className="size-4" /> {t(`water.tabs.${k}`)}
            </Link>
          );
        })}
      </nav>

      {!data && <PartState parts={[live]} height="h-64" />}
      {data && data.meters.length + data.tanks.length === 0 && (
        <div className="rounded-xl border border-dashed bg-card p-6 text-sm text-muted-foreground">{team ? t("teamSlice.empty") : t("water.noUnits")}</div>
      )}
      {data && data.meters.length + data.tanks.length > 0 && (
        <>
          {tab === "overview" && <Overview data={data} history={[live, days]} />}
          {tab === "charts" && (
            <ChartsBoard
              app="water"
              org={org}
              team={team}
              canEdit={canAdmin}
              saved={data.settings.charts}
              onSave={async (charts) => {
                await saveWaterSettings(org, { charts });
                await queryClient.invalidateQueries({ queryKey: LIVE_KEY(org) });
              }}
            />
          )}
          {tab === "tanks" && <Tanks data={data} org={org} canAdmin={canAdmin} />}
          {tab === "meters" && (
            <PartState parts={[live, days]} height="h-96">
              <Meters data={data} org={org} canAdmin={canAdmin} />
            </PartState>
          )}
          {tab === "settings" && canAdmin && <WaterSettingsForm data={data} org={org} />}
          <p className="mt-4 text-right text-xs text-muted-foreground">
            {t("water.footer", { m: data.meters.length, t: data.tanks.length, time: fmtTime(data.updatedAt, { hour: "2-digit", minute: "2-digit" }) })}
          </p>
        </>
      )}
    </main>
  );
}

function KpiRow({ data }: { data: WaterOverview }) {
  const k = data.kpis;
  const cur = data.settings.currency;
  return (
    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5">
      <Kpi tone="blue" icon={Droplets} label={t("water.kpi.today")} value={num(k.todayM3, 2)} unit="m³" foot={t("water.kpi.flow", { flow: num(k.flowM3h, 2) })} />
      <Kpi tone="teal" icon={Waves} label={t("water.kpi.month")} value={num(k.monthM3, 1)} unit="m³" foot={t("water.kpi.projected", { m3: num(k.projectedM3, 0) })} />
      <Kpi
        tone="violet"
        icon={ChartColumn}
        label={t("water.kpi.cost")}
        value={money(k.monthCost, cur)}
        foot={data.settings.tariffM3 !== null ? t("water.kpi.projectedCost", { cost: money(k.projectedCost, cur) }) : t("energy.kpi.setInSettings")}
      />
      <Kpi tone={k.tanksLow ? "slate" : "green"} icon={k.tanksLow ? TriangleAlert : Container} label={t("water.kpi.tanksLow")} value={String(k.tanksLow)} foot={t("water.kpi.ofTanks", { n: data.tanks.length })} />
      <Kpi tone={k.metersOffline ? "slate" : "green"} icon={k.metersOffline ? WifiOff : Activity} label={t("water.kpi.offline")} value={String(k.metersOffline)} foot={t("water.kpi.ofMeters", { n: data.meters.length })} />
    </div>
  );
}

const DAY_MS = 86_400_000;
const dayMid = (d: string) => new Date(`${d}T12:00:00`).getTime();
const WATER_BLUE = "oklch(0.62 0.13 235)";

// Daily m³ this month (bars) against the same days of last month (dashed) -- zoom/pan on the days.
function DailyChart({ data }: { data: WaterOverview }) {
  const traces = useMemo<Trace[]>(
    () => [
      { label: t("water.consumptionM3"), color: WATER_BLUE, kind: "bars", width: DAY_MS, x: column(data.daily, (d) => dayMid(d.day)), y: column(data.daily, (d) => d.m3) },
      { label: t("energy.previousMonth"), color: "var(--muted-foreground)", dash: true, x: column(data.daily, (d) => dayMid(d.day)), y: column(data.daily, (d) => d.prevM3) },
    ],
    [data.daily],
  );
  return (
    <ChartGroup full={extentOf(traces)} minSpan={3 * DAY_MS}>
      <Panel icon={ChartColumn} title={t("water.dailyTitle")} className="h-full" aside={<ChartToolbar />}>
        {data.daily.every((r) => !r.m3 && !r.prevM3) ? <Empty>{t("water.noConsumption")}</Empty> : <GroupChart traces={traces} time showX height={270} unit="m³" />}
      </Panel>
    </ChartGroup>
  );
}

// A tank's 24 h level trend: inside a ChartGroup (the tanks tab) all tanks zoom and hover
// together; on its own it gets a group of its own.
function TankTrend({ tank, color }: { tank: Tank; color: string }) {
  const traces = useMemo<Trace[]>(() => [{ label: t("water.level"), color, kind: "area", x: column(tank.trend, (p) => p.t), y: column(tank.trend, (p) => p.v) }], [tank.trend, color]);
  const inGroup = useContext(GroupCtx) !== null;
  const chart = <GroupChart traces={traces} time height={92} unit="m" />;
  return <div className="mt-3">{inGroup ? chart : <ChartGroup full={extentOf(traces)} minSpan={10 * 60_000}>{chart}</ChartGroup>}</div>;
}

function ByAsset({ data }: { data: WaterOverview }) {
  const rows = data.byAsset.map((s, i) => ({ ...s, name: s.name === "__other__" ? t("energy.others") : s.name, color: SECTOR_COLORS[i % SECTOR_COLORS.length]! }));
  const total = rows.reduce((a, r) => a + r.m3, 0);
  const config = Object.fromEntries(rows.map((r) => [r.name, { label: r.name, color: r.color }])) satisfies ChartConfig;
  return (
    <Panel icon={Building2} title={t("water.byAsset")} className="h-full">
      {rows.length === 0 ? (
        <Empty>{t("water.noConsumption")}</Empty>
      ) : (
        <div className="grid items-center gap-4 2xl:grid-cols-2">
          <ChartContainer config={config} className="mx-auto aspect-square w-full max-w-52">
            <PieChart>
              <ChartTooltip content={<ChartTooltipContent hideLabel nameKey="name" />} />
              <Pie data={rows} dataKey="m3" nameKey="name" innerRadius="62%" outerRadius="95%" strokeWidth={2} stroke="var(--card)">
                {rows.map((r) => (
                  <Cell key={r.name} fill={r.color} />
                ))}
              </Pie>
              <text x="50%" y="46%" textAnchor="middle" className="fill-muted-foreground text-[11px]">
                {t("energy.monthTotal")}
              </text>
              <text x="50%" y="57%" textAnchor="middle" className="fill-foreground text-sm font-bold">
                {num(total, 1)} m³
              </text>
            </PieChart>
          </ChartContainer>
          <ul className="space-y-1.5 text-sm">
            {rows.map((r) => (
              <li key={r.name} className="flex items-center gap-2">
                <span className="size-3 shrink-0 rounded-full" style={{ background: r.color }} />
                <span className="min-w-0 flex-1 truncate">{r.name}</span>
                <span className="tabular-nums">{num(r.m3, 1)}</span>
                <span className="w-12 text-right tabular-nums text-muted-foreground">{num(r.pct, 1)}%</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </Panel>
  );
}

const TANK_TONE: Record<Tank["status"], string> = {
  ok: "oklch(0.62 0.13 235)",
  high: "oklch(0.7 0.14 70)",
  low: "oklch(0.6 0.2 25)",
  unconfigured: "oklch(0.62 0.13 235)",
  nodata: "oklch(0.6 0.01 250)",
};

// A tank drawn as a vessel filled to its level, with its 24 h trend underneath.
function TankCard({ tank, onConfigure }: { tank: Tank; onConfigure?: () => void }) {
  const fill = tank.pct ?? (tank.levelM !== null ? 50 : 0);
  const color = TANK_TONE[tank.status];
  return (
    <div className="flex flex-col rounded-xl border bg-card p-4 shadow-xs">
      <div className="mb-2 flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="truncate font-medium">{tank.label}</div>
          <div className="truncate text-xs text-muted-foreground">{tank.sector}</div>
        </div>
        <span
          className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-medium ${
            tank.status === "low" ? "bg-destructive/15 text-destructive" : tank.status === "high" ? "bg-amber-500/15 text-amber-700 dark:text-amber-300" : tank.status === "ok" ? "bg-sky-500/15 text-sky-700 dark:text-sky-300" : "bg-muted text-muted-foreground"
          }`}
        >
          {t(`water.status.${tank.status}`)}
        </span>
      </div>
      <div className="flex items-end gap-4">
        <div className="relative h-28 w-20 shrink-0 overflow-hidden rounded-b-2xl rounded-t-md border-2" style={{ borderColor: color }}>
          <div className="absolute inset-x-0 bottom-0 transition-all duration-700" style={{ height: `${fill}%`, background: `linear-gradient(to top, ${color}, color-mix(in oklch, ${color} 55%, transparent))` }} />
          {[25, 50, 75].map((m) => (
            <div key={m} className="absolute inset-x-0 border-t border-dashed border-foreground/15" style={{ bottom: `${m}%` }} />
          ))}
          {tank.status !== "unconfigured" && tank.config.lowPct > 0 && <div className="absolute inset-x-0 border-t-2 border-destructive/60" style={{ bottom: `${tank.config.lowPct}%` }} />}
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-3xl font-bold tabular-nums">{tank.pct !== null ? `${num(tank.pct, 0)}%` : "—"}</div>
          <div className="text-sm text-muted-foreground tabular-nums">
            {num(tank.levelM, 2)} m{tank.config.maxLevelM ? ` / ${num(tank.config.maxLevelM, 2)} m` : ""}
          </div>
          {tank.volumeM3 !== null && <div className="text-sm tabular-nums">{t("water.volume", { v: num(tank.volumeM3, 1), c: num(tank.config.capacityM3, 0) })}</div>}
          <div className="mt-1 text-[11px] text-muted-foreground">{tank.lastReadingAt ? fmtDateTime(tank.lastReadingAt) : t("energy.noReadings")}</div>
        </div>
      </div>
      {tank.trend.length > 1 && <TankTrend tank={tank} color={color} />}
      {onConfigure && (
        <button type="button" onClick={onConfigure} className="mt-2 self-start text-xs text-primary hover:underline">
          {tank.status === "unconfigured" ? t("water.configureTank") : t("water.editTank")}
        </button>
      )}
    </div>
  );
}

// history: the parts the month-to-date cards need (the tank cards need only the live part).
function Overview({ data, history }: { data: WaterOverview; history: Part[] }) {
  const critical = [...data.tanks].sort((a, b) => (a.pct ?? 999) - (b.pct ?? 999)).slice(0, 4);
  return (
    <div className="flex flex-col gap-4">
      <PartState parts={history} height="h-28">
        <KpiRow data={data} />
      </PartState>
      <div className="grid gap-4 lg:grid-cols-12">
        <div className="lg:col-span-7 xl:col-span-8 2xl:col-span-9">
          <PartState parts={history} height="h-80">
            <DailyChart data={data} />
          </PartState>
        </div>
        <div className="lg:col-span-5 xl:col-span-4 2xl:col-span-3">
          <PartState parts={history} height="h-80">
            <ByAsset data={data} />
          </PartState>
        </div>
      </div>
      {critical.length > 0 && (
        <section>
          <h2 className="mb-2 text-sm font-semibold">{t("water.lowestTanks")}</h2>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {critical.map((tk) => (
              <TankCard key={tk.deviceId} tank={tk} />
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

function useSaveWater(org: string) {
  const queryClient = useQueryClient();
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const save = useMutation({
    mutationFn: (body: Parameters<typeof saveWaterSettings>[1]) => saveWaterSettings(org, body),
    onMutate: () => setMsg(null),
    onSuccess: () => {
      setMsg({ ok: true, text: t("energy.settings.saved") });
      void queryClient.invalidateQueries({ queryKey: ["water", org] });
    },
    onError: (e) => setMsg({ ok: false, text: e instanceof Error ? e.message : String(e) }),
  });
  return { save, msg };
}
const n = (v: string) => (v.trim() === "" ? undefined : Number(v.replace(",", ".")));
const input = "w-full rounded border bg-background px-2 py-1.5 text-sm";

function Tanks({ data, org, canAdmin }: { data: WaterOverview; org: string; canAdmin: boolean }) {
  const [editing, setEditing] = useState<string | null>(null);
  const tank = data.tanks.find((tk) => tk.deviceId === editing);
  // One 24 h window for every tank's trend (zoom one, all follow).
  const tanksFull = useMemo(() => extentOf(data.tanks.map((tk) => ({ label: "", color: "", x: column(tk.trend, (p) => p.t), y: new Float64Array() }))), [data.tanks]);
  if (!data.tanks.length) return <Empty>{t("water.noTanks")}</Empty>;
  return (
    <div className="flex flex-col gap-4">
      {tank && <TankForm tank={tank} org={org} onDone={() => setEditing(null)} />}
      <ChartGroup full={tanksFull} minSpan={10 * 60_000}>
        <ChartToolbar className="justify-end" />
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-6">
          {data.tanks.map((tk) => (
            <TankCard key={tk.deviceId} tank={tk} onConfigure={canAdmin ? () => setEditing(tk.deviceId) : undefined} />
          ))}
        </div>
      </ChartGroup>
    </div>
  );
}

function TankForm({ tank, org, onDone }: { tank: Tank; org: string; onDone: () => void }) {
  const c = tank.config;
  const [f, setF] = useState({ max: c.maxLevelM?.toString() ?? "", cap: c.capacityM3?.toString() ?? "", low: String(c.lowPct), high: String(c.highPct) });
  const { save, msg } = useSaveWater(org);
  return (
    <Panel icon={Container} title={t("water.tankSettings", { name: tank.label })}>
      <form
        className="grid gap-3 sm:grid-cols-4"
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate({ tanks: { [tank.deviceId]: { maxLevelM: n(f.max), capacityM3: n(f.cap), lowPct: n(f.low), highPct: n(f.high) } } }, { onSuccess: onDone });
        }}
      >
        {(
          [
            ["max", "water.maxLevel"],
            ["cap", "water.capacity"],
            ["low", "water.lowPct"],
            ["high", "water.highPct"],
          ] as const
        ).map(([k, label]) => (
          <label key={k} className="flex flex-col gap-1 text-xs text-muted-foreground">
            {t(label)}
            <input inputMode="decimal" value={f[k]} onChange={(e) => setF({ ...f, [k]: e.target.value })} className={input} />
          </label>
        ))}
        <div className="flex items-center gap-2 sm:col-span-4">
          <Button type="submit" size="sm" disabled={save.isPending}>{t("common.save")}</Button>
          <Button type="button" size="sm" variant="outline" onClick={onDone}>{t("common.cancel")}</Button>
          {msg && !msg.ok && <span className="text-sm text-destructive">{msg.text}</span>}
          <span className="text-xs text-muted-foreground">{t("water.tankHelp")}</span>
        </div>
      </form>
    </Panel>
  );
}

function Meters({ data, org, canAdmin }: { data: WaterOverview; org: string; canAdmin: boolean }) {
  const { save, msg } = useSaveWater(org);
  const [q, setQ] = useState("");
  const rows = data.meters.filter((m) => !q || `${m.label} ${m.sector}`.toLowerCase().includes(q.toLowerCase()));
  if (!data.meters.length) return <Empty>{t("water.noMeters")}</Empty>;
  return (
    <Panel icon={Gauge} title={t("water.metersTitle")} aside={<input value={q} onChange={(e) => setQ(e.target.value)} placeholder={t("common.search")} className="w-48 rounded border bg-background px-2 py-1 text-sm" />}>
      {msg && <p className={`mb-2 text-sm ${msg.ok ? "text-emerald-700 dark:text-emerald-400" : "text-destructive"}`}>{msg.text}</p>}
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b text-left text-xs uppercase text-muted-foreground">
              <th className="py-2 pr-2 font-medium">{t("water.meter")}</th>
              <th className="py-2 pr-2 font-medium">{t("water.status.label")}</th>
              <th className="py-2 pr-2 text-right font-medium">{t("water.counter")}</th>
              <th className="py-2 pr-2 text-right font-medium">{t("water.litersPerPulse")}</th>
              <th className="py-2 pr-2 text-right font-medium">{t("water.todayCol")}</th>
              <th className="py-2 pr-2 text-right font-medium">{t("water.monthCol")}</th>
              <th className="py-2 text-right font-medium">{t("water.flowCol")}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((m) => (
              <tr key={m.deviceId} className="border-b last:border-0">
                <td className="py-2 pr-2">
                  <div className="font-medium">{m.label}</div>
                  <div className="text-xs text-muted-foreground">{m.sector}</div>
                </td>
                <td className="py-2 pr-2">
                  <span className={`flex items-center gap-1.5 text-xs ${m.online ? "text-emerald-700 dark:text-emerald-400" : "text-muted-foreground"}`}>
                    <span className={`size-2 rounded-full ${m.online ? "bg-emerald-500" : "bg-muted-foreground/40"}`} />
                    {m.online ? t("telemetry.online") : t("telemetry.offline")}
                  </span>
                  <span className="text-[11px] text-muted-foreground">{m.lastReadingAt ? fmtDateTime(m.lastReadingAt) : "—"}</span>
                </td>
                <td className="py-2 pr-2 text-right tabular-nums">{num(m.lastPulses)}</td>
                <td className="py-2 pr-2 text-right">
                  {canAdmin ? (
                    <input
                      key={m.litersPerPulse}
                      defaultValue={m.litersPerPulse}
                      inputMode="decimal"
                      aria-label={t("water.litersPerPulse")}
                      className="w-20 rounded border bg-background px-1.5 py-0.5 text-right text-sm"
                      onBlur={(e) => {
                        const v = n(e.target.value);
                        if (v && v > 0 && v !== m.litersPerPulse) save.mutate({ meters: { [m.deviceId]: { litersPerPulse: v } } });
                      }}
                    />
                  ) : (
                    <span className="tabular-nums">{num(m.litersPerPulse, 2)}</span>
                  )}
                </td>
                <td className="py-2 pr-2 text-right tabular-nums">{num(m.todayM3, 2)} m³</td>
                <td className="py-2 pr-2 text-right tabular-nums">{num(m.monthM3, 1)} m³</td>
                <td className="py-2 text-right tabular-nums">{m.flowM3h !== null ? `${num(m.flowM3h, 2)} m³/h` : "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Panel>
  );
}

function WaterSettingsForm({ data, org }: { data: WaterOverview; org: string }) {
  const s = data.settings;
  const [f, setF] = useState({ tariff: s.tariffM3?.toString() ?? "", currency: s.currency, lpp: String(s.defaultLitersPerPulse) });
  const { save, msg } = useSaveWater(org);
  return (
    <Panel icon={Settings} title={t("water.tabs.settings")} className="max-w-2xl">
      <form
        className="grid gap-4 sm:grid-cols-2"
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate({ tariffM3: n(f.tariff) ?? null, currency: f.currency, defaultLitersPerPulse: n(f.lpp) ?? 1 });
        }}
      >
        <label className="flex flex-col gap-1 text-sm">
          <span className="text-xs font-medium text-muted-foreground">{t("water.tariff")}</span>
          <div className="flex gap-2">
            <input inputMode="decimal" value={f.tariff} onChange={(e) => setF({ ...f, tariff: e.target.value })} placeholder="12.50" className={input} />
            <select value={f.currency} onChange={(e) => setF({ ...f, currency: e.target.value })} className="rounded border bg-background px-2 text-sm">
              {["BRL", "USD", "EUR"].map((c) => (
                <option key={c}>{c}</option>
              ))}
            </select>
          </div>
        </label>
        <label className="flex flex-col gap-1 text-sm">
          <span className="text-xs font-medium text-muted-foreground">{t("water.defaultLpp")}</span>
          <input inputMode="decimal" value={f.lpp} onChange={(e) => setF({ ...f, lpp: e.target.value })} className={input} />
          <span className="text-xs text-muted-foreground">{t("water.defaultLppHelp")}</span>
        </label>
        <div className="flex items-center gap-3 sm:col-span-2">
          <Button type="submit" disabled={save.isPending}>{t("common.save")}</Button>
          {msg && <span className={`text-sm ${msg.ok ? "text-emerald-700 dark:text-emerald-400" : "text-destructive"}`}>{msg.text}</span>}
        </div>
      </form>
    </Panel>
  );
}
