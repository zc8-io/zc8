import { useState } from "react";
import { useTeamSlice } from "@/lib/team-search";
import { appViewQuery } from "@/lib/app-view";
import { TeamViewBar } from "@/components/TeamViewBar";
import { Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Building2, ChartColumn, ChartLine, DollarSign, Gauge, LayoutDashboard, Settings, Zap } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { meContextQuery } from "@/lib/me-context";
import { useLivePulse } from "@/lib/live-pulse";
import { ChartGroup, ChartToolbar, GroupChart } from "@/components/charts/ChartGroup";
import { column, extentOf } from "@/components/charts/traces";
import type { Trace } from "@/components/charts/SignalChart";
import { ENERGY_TABS, energyQualityQuery, money, num, partsOf, saveEnergySettings, useEnergyData, type EnergyOverview, type EnergyTab } from "@/lib/energy";
import { PartState } from "@/components/dashboard/PartState";
import { fmtTime, t } from "@/i18n";
import { EnergyBoard } from "./EnergyBoard";
import { ChartsBoard } from "@/components/charts/ChartsBoard";
import {
  CostPanel,
  DemandChart,
  DemandTodayChart,
  Kpi,
  Panel,
  QualityTable,
  SectorsDonut,
  StatusBar,
} from "./widgets";

// Energy Center (/{org}/energy; DECISIONS.md D23): consumption, demand vs contract, consumption by
// sector, power quality and cost, from the org's electrical meters (energy_*, power_*, current_*,
// voltage_* readings). Three parts feed it (lib/energy.ts useEnergyData): live, closed days (kept in
// the browser) and closed months -- the page waits only for the live part; each card for its own.

const TAB_ICON: Record<EnergyTab, LucideIcon> = {
  overview: LayoutDashboard,
  charts: ChartLine,
  demand: Gauge,
  sectors: Building2,
  quality: Zap,
  cost: DollarSign,
  settings: Settings,
};

const LIVE_KEY = (org: string) => ["energy", org, "live"];

export function EnergyCenter({ org, tab: wanted }: { org: string; tab?: EnergyTab }) {
  const tab = wanted ?? "overview";
  const team = useTeamSlice();
  const { data, ...parts } = useEnergyData(org, [], team);
  // A meter reported (NATS): refetch every live part on the page, filtered widgets included.
  useLivePulse(org, parts.live.data?.meters.map((m) => m.deviceId), LIVE_KEY(org));
  const { data: me } = useQuery(meContextQuery);
  const myOrg = me?.orgs.find((o) => o.slug === org);
  // Settings: org owners/admins and teams that manage the app (D43) -- the API decides.
  const { data: view } = useQuery(appViewQuery(org, "energy", team));
  const canAdmin = !!view?.features.settings;
  const hasAlerts = !!myOrg?.apps.includes("alerts");
  const queryClient = useQueryClient();

  return (
    <main className="mx-auto w-full max-w-[1600px] p-4 md:p-6 2xl:max-w-none 2xl:px-8">
      <header className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <span className="flex size-11 items-center justify-center rounded-xl bg-primary text-primary-foreground">
            <Zap className="size-6" />
          </span>
          <div>
            <h1 className="flex items-center gap-2 text-xl font-bold leading-tight">
              {t("apps.energy")}
            </h1>
            <p className="text-sm text-muted-foreground">{t("energy.tagline")}</p>
          </div>
        </div>
        {data && <StatusBar status={data.status} />}
      </header>
      <TeamViewBar org={org} app="energy" team={team} devices={data?.meters.map((m) => m.deviceId)} reportTemplate="energy" />

      <nav className="mb-5 flex flex-wrap gap-1 border-b" role="tablist">
        {ENERGY_TABS.filter((k) => k !== "settings" || canAdmin).map((k) => {
          const Icon = TAB_ICON[k];
          return (
            <Link
              key={k}
              to="/$org/energy"
              params={{ org }}
              search={(s) => ({ ...s, tab: k })}
              role="tab"
              aria-selected={tab === k}
              className={`-mb-px flex items-center gap-1.5 border-b-2 px-3 py-2 text-sm font-medium transition-colors ${
                tab === k ? "border-primary text-foreground" : "border-transparent text-muted-foreground hover:text-foreground"
              }`}
            >
              <Icon className="size-4" /> {t(`energy.tabs.${k}`)}
            </Link>
          );
        })}
      </nav>

      {!data && <PartState parts={[parts.live]} height="h-64" />}
      {data && data.meters.length === 0 && (
        <div className="rounded-xl border border-dashed bg-card p-6 text-sm text-muted-foreground">{team ? t("teamSlice.empty") : t("energy.noMeters")}</div>
      )}
      {data && data.meters.length > 0 && (
        <>
          {tab === "overview" && <EnergyBoard org={org} data={data} parts={parts} canAdmin={canAdmin} hasAlerts={hasAlerts} />}
          {tab === "charts" && (
            <ChartsBoard
              app="energy"
              org={org}
              team={team}
              canEdit={canAdmin}
              saved={data.settings.charts}
              onSave={async (charts) => {
                await saveEnergySettings(org, { charts });
                await queryClient.invalidateQueries({ queryKey: LIVE_KEY(org) });
              }}
            />
          )}
          {tab === "demand" && (
            <PartState parts={partsOf(parts, ["live", "days"])} height="h-96">
              <Demand data={data} org={org} />
            </PartState>
          )}
          {tab === "sectors" && (
            <PartState parts={partsOf(parts, ["live", "days"])} height="h-96">
              <SectorsDonut data={data} big />
            </PartState>
          )}
          {tab === "quality" && <Quality org={org} data={data} />}
          {tab === "cost" && (
            <PartState parts={partsOf(parts, ["live", "days", "months"])} height="h-96">
              <Cost data={data} org={org} />
            </PartState>
          )}
          {tab === "settings" && canAdmin && <SettingsForm org={org} data={data} />}
          <p className="mt-4 text-right text-xs text-muted-foreground">
            {t("energy.footer", { n: data.meters.length, time: fmtTime(data.updatedAt, { hour: "2-digit", minute: "2-digit" }) })}
          </p>
        </>
      )}
    </main>
  );
}

function Demand({ data, org }: { data: EnergyOverview; org: string }) {
  const s = data.settings;
  const peak = data.demand.monthMaxKw;
  return (
    <div className="flex flex-col gap-4">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Kpi tone="teal" icon={Gauge} label={t("energy.kpi.demand")} value={num(data.now.demandKw)} unit="kW" foot={t("energy.kpi.last15")} />
        <Kpi tone="blue" icon={ChartColumn} label={t("energy.monthPeak")} value={num(peak)} unit="kW" foot={t("energy.highest15")} />
        <Kpi tone="slate" icon={Gauge} label={t("energy.kpi.contracted")} value={num(s.contractedDemandKw)} unit="kW" foot={s.contractedDemandKw ? "" : t("energy.kpi.setInSettings")} />
        <Kpi
          tone="violet"
          icon={Gauge}
          label={t("energy.utilization")}
          value={s.contractedDemandKw && peak !== null ? num((peak / s.contractedDemandKw) * 100) : "—"}
          unit="%"
          foot={t("energy.utilizationHelp")}
          progress={s.contractedDemandKw && peak !== null ? peak / s.contractedDemandKw : null}
        />
      </div>
      <DemandTodayChart data={data} org={org} />
      <DemandChart data={data} height={300} />
    </div>
  );
}

const PHASE_COLORS = ["var(--chart-1)", "var(--chart-3)", "var(--chart-5)"];

function Quality({ org, data }: { org: string; data: EnergyOverview }) {
  const [meter, setMeter] = useState<string | null>(null);
  const { data: q } = useQuery(energyQualityQuery(org, meter, useTeamSlice()));
  // Phase voltages and currents of the last 24 h: one zoom/pan/cursor for both charts (i2 style).
  const chart = (prefix: "voltage_u" | "current_i", unit: string) => {
    const series = [1, 2, 3].map((n) => q?.history.find((h) => h.sensorType === `${prefix}${n}`)?.points ?? []);
    if (!series.some((s) => s.length)) return null;
    const traces: Trace[] = series.map((pts, i) => ({ label: `L${i + 1}`, color: PHASE_COLORS[i]!, x: column(pts, (p) => p.t), y: column(pts, (p) => p.v) }));
    return (
      <Panel icon={Zap} title={`${t(prefix === "voltage_u" ? "energy.q.voltage_ln" : "energy.q.current")} · 24 h`}>
        <GroupChart traces={traces} time showX height={240} unit={unit} />
      </Panel>
    );
  };
  const phaseFull = extentOf((q?.history ?? []).map((h) => ({ label: "", color: "", x: column(h.points, (p) => p.t), y: new Float64Array() })));
  return (
    <div className="flex flex-col gap-4">
      <label className="flex max-w-md flex-col gap-1 text-xs text-muted-foreground">
        {t("energy.meter")}
        <select value={meter ?? ""} onChange={(e) => setMeter(e.target.value || null)} className="rounded border bg-background px-2 py-1.5 text-sm text-foreground">
          <option value="">{t("energy.allMeters")}</option>
          {data.meters.map((m) => (
            <option key={m.deviceId} value={m.deviceId}>{m.label}</option>
          ))}
        </select>
      </label>
      <QualityTable rows={q?.rows ?? data.quality} />
      {meter ? (
        <ChartGroup full={phaseFull} minSpan={5 * 60_000}>
          <ChartToolbar className="justify-end" />
          <div className="grid gap-4 lg:grid-cols-2">
            {chart("voltage_u", "V")}
            {chart("current_i", "A")}
          </div>
        </ChartGroup>
      ) : (
        <p className="text-sm text-muted-foreground">{t("energy.pickMeterForCharts")}</p>
      )}
    </div>
  );
}

function Cost({ data, org }: { data: EnergyOverview; org: string }) {
  const cur = data.settings.currency;
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <CostPanel data={data} org={org} />
      <Panel icon={DollarSign} title={t("energy.byMonth")}>
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b text-left text-xs uppercase text-muted-foreground">
              <th className="py-2 font-medium">{t("energy.month")}</th>
              <th className="py-2 text-right font-medium">kWh</th>
              <th className="py-2 text-right font-medium">{t("energy.cost")}</th>
            </tr>
          </thead>
          <tbody>
            {[...data.cost.months].reverse().map((m) => (
              <tr key={m.month} className="border-b last:border-0">
                <td className="py-1.5">{new Date(`${m.month}-15T12:00:00`).toLocaleDateString(undefined, { month: "long", year: "numeric" })}</td>
                <td className="py-1.5 text-right tabular-nums">{num(m.kwh)}</td>
                <td className="py-1.5 text-right tabular-nums">{money(m.cost, cur)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <Link to="/$org/reports" params={{ org }} className="mt-3 text-sm text-primary hover:underline">
          {t("energy.statementHelp")}
        </Link>
      </Panel>
    </div>
  );
}

function SettingsForm({ org, data }: { org: string; data: EnergyOverview }) {
  const queryClient = useQueryClient();
  const s = data.settings;
  const [f, setF] = useState({ contracted: s.contractedDemandKw?.toString() ?? "", tariff: s.tariff?.toString() ?? "", currency: s.currency, pf: s.pfTarget.toString() });
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const save = useMutation({
    mutationFn: () => {
      const n = (v: string) => (v.trim() === "" ? null : Number(v.replace(",", ".")));
      return saveEnergySettings(org, { contractedDemandKw: n(f.contracted), tariff: n(f.tariff), currency: f.currency, pfTarget: n(f.pf) ?? 0.92 });
    },
    onSuccess: () => {
      setMsg({ ok: true, text: t("energy.settings.saved") });
      void queryClient.invalidateQueries({ queryKey: ["energy", org] });
    },
    onError: (e) => setMsg({ ok: false, text: e instanceof Error ? e.message : String(e) }),
  });
  const input = "rounded border bg-background px-2 py-1.5 text-sm";
  return (
    <Panel icon={Settings} title={t("energy.tabs.settings")} className="max-w-2xl">
      <form
        className="grid gap-4 sm:grid-cols-2"
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate();
        }}
      >
        <label className="flex flex-col gap-1 text-sm">
          <span className="text-xs font-medium text-muted-foreground">{t("energy.settings.contracted")}</span>
          <input inputMode="decimal" value={f.contracted} onChange={(e) => setF({ ...f, contracted: e.target.value })} placeholder="950" className={input} />
          <span className="text-xs text-muted-foreground">{t("energy.settings.contractedHelp")}</span>
        </label>
        <label className="flex flex-col gap-1 text-sm">
          <span className="text-xs font-medium text-muted-foreground">{t("energy.settings.tariff")}</span>
          <div className="flex gap-2">
            <input inputMode="decimal" value={f.tariff} onChange={(e) => setF({ ...f, tariff: e.target.value })} placeholder="0.45" className={`${input} flex-1`} />
            <select value={f.currency} onChange={(e) => setF({ ...f, currency: e.target.value })} className={input}>
              {["BRL", "USD", "EUR"].map((c) => (
                <option key={c}>{c}</option>
              ))}
            </select>
          </div>
          <span className="text-xs text-muted-foreground">{t("energy.settings.tariffHelp")}</span>
        </label>
        <label className="flex flex-col gap-1 text-sm">
          <span className="text-xs font-medium text-muted-foreground">{t("energy.settings.pf")}</span>
          <input inputMode="decimal" value={f.pf} onChange={(e) => setF({ ...f, pf: e.target.value })} className={input} />
          <span className="text-xs text-muted-foreground">{t("energy.settings.pfHelp")}</span>
        </label>
        <div className="flex items-end gap-3 sm:col-span-2">
          <Button type="submit" disabled={save.isPending}>{t("common.save")}</Button>
          {msg && <span className={`text-sm ${msg.ok ? "text-emerald-700 dark:text-emerald-400" : "text-destructive"}`}>{msg.text}</span>}
        </div>
      </form>
      <p className="mt-4 text-xs text-muted-foreground">{t("energy.settings.sectorsHelp")}</p>
    </Panel>
  );
}
