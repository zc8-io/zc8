import { useState } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { API_URL, apiFetch } from "@/lib/api";
import { ChevronLeft, Plus, Sprout } from "lucide-react";
import { Button } from "@/components/ui/button";
import { TeamViewBar } from "@/components/TeamViewBar";
import { cn } from "@/lib/utils";
import { fmtDateTime, fmtNumber, t } from "@/i18n";
import {
  BACKGROUNDS,
  flowLh,
  fmtAgo,
  irrigationCall,
  liveQuery,
  readingsOf,
  siteQuery,
  sitesQuery,
  valveOpen,
  zoneMoisture,
  zoneStatus,
  type Background,
  type Element,
  type Live,
  type SiteDetail,
  type SiteSummary,
} from "@/lib/irrigation";
import { SiteLayout } from "./Layout";
import { KIND_COLOR, KIND_ICON, STATUS_COLOR } from "./glyphs";
import { Field, LayoutEditor, Panel } from "./Editor";
import { Experiments } from "./Experiments";

// Irrigation (/{org}/irrigation, ?team= = a team's view, ?site=, ?tab=live|edit|experiments, ?exp=;
// DECISIONS.md D51): the org's irrigated areas drawn as layouts -- sprinklers, valves, pipes, zones,
// soil probes by depth, hydrometers, pressure, weather -- live, and the agronomy experiments run on
// them. Managers (the site's team leads, teams granted "manager") edit layouts and experiments;
// operators write the field log; everyone with the app watches.

export type IrrigationSearch = { team?: string; site?: string; tab?: "live" | "edit" | "experiments"; exp?: string };
const input = "w-full rounded border bg-background px-2 py-1.5 text-sm";

export function IrrigationApp({ org, search }: { org: string; search: IrrigationSearch }) {
  const nav = useNavigate();
  const go = (s: Partial<IrrigationSearch>) => void nav({ to: "/$org/irrigation", params: { org }, search: { ...search, ...s } });
  return (
    <div className="mx-auto w-full max-w-[110rem] space-y-4 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          {search.site && (
            <Button size="icon-sm" variant="ghost" aria-label={t("irrigation.allSites")} onClick={() => go({ site: undefined, tab: undefined, exp: undefined })}>
              <ChevronLeft className="size-4" />
            </Button>
          )}
          <Sprout className="size-5 text-emerald-600" />
          <h1 className="text-xl font-semibold">{t("apps.irrigation")}</h1>
        </div>
        <TeamViewBar org={org} app="irrigation" team={search.team} />
      </div>
      {search.site ? <SiteView org={org} search={search} go={go} /> : <SiteList org={org} team={search.team} onOpen={(id) => go({ site: id, tab: "live" })} />}
    </div>
  );
}

function SiteList({ org, team, onOpen }: { org: string; team?: string; onOpen: (id: string) => void }) {
  const q = useQuery(sitesQuery(org, team));
  const [creating, setCreating] = useState(false);
  if (!q.data) return <p className="text-sm text-muted-foreground">{q.error ? (q.error as Error).message : t("common.loading")}</p>;
  return (
    <div className="space-y-4">
      <p className="max-w-3xl text-sm text-muted-foreground">{t("irrigation.intro")}</p>
      {q.data.canCreate && !creating && (
        <Button size="sm" onClick={() => setCreating(true)}>
          <Plus className="size-4" /> {t("irrigation.newSite")}
        </Button>
      )}
      {creating && <NewSite org={org} team={team} owners={q.data.owners} onDone={(id) => (setCreating(false), id && onOpen(id))} />}
      {q.data.sites.length === 0 && !creating && <p className="rounded-xl border border-dashed p-6 text-sm text-muted-foreground">{t("irrigation.noSites")}</p>}
      <ul className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
        {q.data.sites.map((s) => (
          <li key={s.id}>
            <SiteCard org={org} team={team} s={s} onOpen={() => onOpen(s.id)} />
          </li>
        ))}
      </ul>
    </div>
  );
}

function SiteCard({ org, team, s, onOpen }: { org: string; team?: string; s: SiteSummary; onOpen: () => void }) {
  const detail = useQuery(siteQuery(org, team, s.id));
  return (
    <button type="button" onClick={onOpen} className="group w-full overflow-hidden rounded-xl border bg-card text-left shadow-xs transition-shadow hover:shadow-md">
      <div className="pointer-events-none">
        {detail.data ? (
          <SiteLayout background={detail.data.site.background} width={detail.data.site.widthM} length={detail.data.site.lengthM} elements={detail.data.elements} pipes={detail.data.site.pipes} zones={detail.data.site.zones} />
        ) : (
          <div className="bg-muted" style={{ aspectRatio: `${s.widthM} / ${s.lengthM}` }} />
        )}
      </div>
      <div className="p-3">
        <p className="font-medium group-hover:underline">{s.name}</p>
        <p className="text-xs text-muted-foreground">
          {fmtNumber(s.widthM)} × {fmtNumber(s.lengthM)} m · {t("irrigation.zonesCount", { n: s.zones })}
          {s.team && ` · ${s.team}`}
        </p>
        <p className="mt-1 flex flex-wrap gap-x-2 text-xs text-muted-foreground">
          {Object.entries(s.elements).map(([k, n]) => (
            <span key={k}>
              {n} {t(`irrigation.kind.${k as keyof typeof KIND_ICON}`).toLowerCase()}
            </span>
          ))}
        </p>
      </div>
    </button>
  );
}

function NewSite({ org, team, owners, onDone }: { org: string; team?: string; owners: { org: boolean; teams: { id: string; slug: string }[] }; onDone: (id?: string) => void }) {
  const qc = useQueryClient();
  const [f, setF] = useState({ name: "", placeId: "", background: "soccer" as Background, widthM: "115", lengthM: "78", teamId: owners.org ? "" : (owners.teams[0]?.id ?? "") });
  const [error, setError] = useState<string | null>(null);
  // D93: the area is a place of Smart Buildings (an outdoor area, usually); Irrigation doesn't create places
  const places = useQuery({
    queryKey: ["irrigation-places", org, team],
    queryFn: async () => {
      const r = await apiFetch(`${API_URL}/api/orgs/${org}/irrigation/places${team ? `?team=${team}` : ""}`);
      if (!r.ok) throw new Error(`${r.status}`);
      return (await r.json()) as { id: string; kind: string | null; name: string; label: string }[];
    },
  });
  const create = useMutation({
    mutationFn: () =>
      irrigationCall<{ id: string }>(org, team, "POST", "/sites", { name: f.name, placeId: f.placeId, background: f.background, widthM: Number(f.widthM), lengthM: Number(f.lengthM), ...(team ? {} : { teamId: f.teamId || null }) }),
    onMutate: () => setError(null),
    onError: (e) => setError((e as Error).message),
    onSuccess: async (row) => {
      await qc.invalidateQueries({ queryKey: ["irrigation", org] });
      onDone(row.id);
    },
  });
  return (
    <form
      className="max-w-xl space-y-3 rounded-xl border bg-card p-4 shadow-xs"
      onSubmit={(e) => {
        e.preventDefault();
        create.mutate();
      }}
    >
      <h2 className="font-semibold">{t("irrigation.newSite")}</h2>
      <Field label={t("irrigation.place")}>
        <select
          required
          className={input}
          value={f.placeId}
          onChange={(e) => {
            const p = places.data?.find((x) => x.id === e.target.value);
            setF({ ...f, placeId: e.target.value, name: f.name || p?.name || "" });
          }}
        >
          <option value="">{places.data?.length ? t("irrigation.pickPlace") : t("irrigation.noPlaces")}</option>
          {(places.data ?? []).map((p) => (
            <option key={p.id} value={p.id}>
              {p.label}
            </option>
          ))}
        </select>
      </Field>
      <Field label={t("irrigation.edit.name")}>
        <input required className={input} value={f.name} maxLength={120} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder={t("irrigation.sitePlaceholder")} />
      </Field>
      <div className="grid grid-cols-3 gap-2">
        <Field label={t("irrigation.background")}>
          <select
            className={input}
            value={f.background}
            onChange={(e) => {
              const b = e.target.value as Background;
              setF({ ...f, background: b, ...(b === "soccer" ? { widthM: "115", lengthM: "78" } : {}) });
            }}
          >
            {BACKGROUNDS.map((b) => (
              <option key={b} value={b}>
                {t(`irrigation.bg.${b}`)}
              </option>
            ))}
          </select>
        </Field>
        <Field label={t("irrigation.width")}>
          <input required className={input} inputMode="decimal" value={f.widthM} onChange={(e) => setF({ ...f, widthM: e.target.value })} />
        </Field>
        <Field label={t("irrigation.length")}>
          <input required className={input} inputMode="decimal" value={f.lengthM} onChange={(e) => setF({ ...f, lengthM: e.target.value })} />
        </Field>
      </div>
      {f.background === "soccer" && <p className="text-xs text-muted-foreground">{t("irrigation.soccerHint")}</p>}
      {!team && (owners.teams.length > 0 || owners.org) && (
        <Field label={t("irrigation.owner")}>
          <select className={input} value={f.teamId} onChange={(e) => setF({ ...f, teamId: e.target.value })}>
            {owners.org && <option value="">{t("irrigation.ownerOrg")}</option>}
            {owners.teams.map((tm) => (
              <option key={tm.id} value={tm.id}>
                {tm.slug}
              </option>
            ))}
          </select>
        </Field>
      )}
      {error && <p className="text-sm text-destructive">{error}</p>}
      <div className="flex gap-2">
        <Button type="submit" disabled={!f.name.trim() || !f.placeId || create.isPending}>
          {t("common.create")}
        </Button>
        <Button type="button" variant="outline" onClick={() => onDone()}>
          {t("common.cancel")}
        </Button>
      </div>
    </form>
  );
}

function SiteView({ org, search, go }: { org: string; search: IrrigationSearch; go: (s: Partial<IrrigationSearch>) => void }) {
  const q = useQuery(siteQuery(org, search.team, search.site!));
  const tab = search.tab ?? "live";
  if (!q.data) return <p className="text-sm text-muted-foreground">{q.error ? (q.error as Error).message : t("common.loading")}</p>;
  const d = q.data;
  const tabs = (["live", ...(d.canManage ? ["edit"] : []), "experiments"] as const).filter(Boolean) as IrrigationSearch["tab"][];
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h2 className="text-lg font-semibold">{d.site.name}</h2>
          {d.site.description && <p className="text-sm text-muted-foreground">{d.site.description}</p>}
        </div>
        <nav className="flex gap-1 rounded-lg border bg-card p-1">
          {tabs.map((x) => (
            <button key={x} type="button" onClick={() => go({ tab: x })} className={cn("rounded-md px-3 py-1 text-sm", tab === x ? "bg-primary text-primary-foreground" : "hover:bg-muted")}>
              {t(`irrigation.tab.${x!}`)}
            </button>
          ))}
        </nav>
      </div>
      {tab === "edit" && d.canManage ? (
        <LayoutEditor org={org} team={search.team} detail={d} onSaved={() => undefined} />
      ) : tab === "experiments" ? (
        <Experiments org={org} team={search.team} detail={d} selected={search.exp} onSelect={(id) => go({ exp: id })} />
      ) : (
        <LiveView org={org} team={search.team} detail={d} />
      )}
    </div>
  );
}

function LiveView({ org, team, detail }: { org: string; team?: string; detail: SiteDetail }) {
  const live = useQuery(liveQuery(org, team, detail.site.id));
  const [sel, setSel] = useState<string | null>(null);
  const els = detail.elements;
  const selected = els.find((e) => e.id === sel);
  const weather = els.filter((e) => e.kind === "weather" && e.deviceId);
  return (
    <div className="grid gap-4 xl:grid-cols-[1fr_22rem]">
      <div className="min-w-0 space-y-2">
        <div className="overflow-hidden rounded-xl border">
          <SiteLayout
            background={detail.site.background}
            width={detail.site.widthM}
            length={detail.site.lengthM}
            elements={els}
            pipes={detail.site.pipes}
            zones={detail.site.zones}
            live={live.data}
            selected={sel ? { kind: "element", id: sel } : null}
            onPointerDown={(hit) => setSel(hit.kind === "element" ? (hit.id ?? null) : null)}
          />
        </div>
        <LegendRow />
        <p className="text-xs text-muted-foreground">
          {live.data ? t("irrigation.liveAt", { when: fmtDateTime(live.data.at) }) : live.isPending ? t("common.loading") : (live.error as Error | null)?.message}
          {" · "}
          {t("irrigation.valvesReadOnly")}
        </p>
      </div>
      <aside className="space-y-3">
        {selected && <ElementCard org={org} e={selected} live={live.data} detail={detail} onClose={() => setSel(null)} />}
        <Panel title={t("irrigation.zones")}>
          {detail.site.zones.length === 0 && <p className="text-sm text-muted-foreground">{t("irrigation.noZones")}</p>}
          <ul className="space-y-2">
            {detail.site.zones.map((z) => {
              const m = zoneMoisture(z, els, live.data);
              const st = zoneStatus(z, m.avg);
              const valve = els.find((e) => e.id === z.valve);
              const open = valve ? valveOpen(live.data, valve) : null;
              const meter = els.find((e) => e.id === z.meter);
              const flow = meter ? flowLh(live.data, meter) : null;
              return (
                <li key={z.id} className="rounded-lg border p-2.5 text-sm">
                  <div className="flex items-center gap-2">
                    <span className="size-3 rounded-sm" style={{ background: z.color ?? "#0ea5e9" }} />
                    <span className="font-medium">{z.name}</span>
                    <span className="ml-auto rounded px-1.5 py-0.5 text-xs font-medium text-white" style={{ background: STATUS_COLOR[st] }}>
                      {t(`irrigation.status.${st}`)}
                    </span>
                  </div>
                  <dl className="mt-1.5 grid grid-cols-2 gap-x-2 gap-y-0.5 text-xs">
                    <dt className="text-muted-foreground">{t("irrigation.moisture")}</dt>
                    <dd className="tabular-nums">
                      {m.avg === null ? (m.raw ? t("irrigation.noPct") : m.probes ? t("irrigation.noRecent") : t("irrigation.noProbe")) : `${fmtNumber(m.avg, { maximumFractionDigits: 1 })}%`}
                      {(z.targetMin != null || z.targetMax != null) && <span className="text-muted-foreground"> ({z.targetMin ?? "…"}–{z.targetMax ?? "…"}%)</span>}
                    </dd>
                    {m.values.length > 1 && (
                      <>
                        <dt className="text-muted-foreground">{t("irrigation.byDepth")}</dt>
                        <dd className="tabular-nums">{m.values.map((v) => `${v.depth ?? "?"} cm ${fmtNumber(v.pct, { maximumFractionDigits: 0 })}%`).join(" · ")}</dd>
                      </>
                    )}
                    <dt className="text-muted-foreground">{t("irrigation.kind.valve")}</dt>
                    <dd>{valve ? `${valve.name}: ${open === null ? (valve.deviceId ? t("irrigation.valveNoState") : t("irrigation.valveUnknown")) : open ? t("irrigation.valveOpen") : t("irrigation.valveClosed")}` : "—"}</dd>
                    {meter && (
                      <>
                        <dt className="text-muted-foreground">{t("irrigation.flow")}</dt>
                        <dd className="tabular-nums">{flow === null ? "—" : `${fmtNumber(flow, { maximumFractionDigits: 0 })} L/h`}</dd>
                      </>
                    )}
                  </dl>
                </li>
              );
            })}
          </ul>
        </Panel>
        {weather.map((w) => (
          <WeatherCard key={w.id} e={w} live={live.data} />
        ))}
      </aside>
    </div>
  );
}

function LegendRow() {
  const items: [string, string][] = [
    [STATUS_COLOR.dry, t("irrigation.status.dry")],
    [STATUS_COLOR.ok, t("irrigation.status.ok")],
    [STATUS_COLOR.wet, t("irrigation.status.wet")],
    ["#16a34a", t("irrigation.valveOpen")],
    ["#dc2626", t("irrigation.valveClosed")],
    ["#0284c7", t("irrigation.pipeLive")],
  ];
  return (
    <ul className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
      {items.map(([c, l]) => (
        <li key={l} className="flex items-center gap-1">
          <span className="size-2.5 rounded-full" style={{ background: c }} />
          {l}
        </li>
      ))}
      <li className="flex items-center gap-1">
        <span className="size-2.5 rounded-full border border-dashed border-muted-foreground" />
        {t("irrigation.unbound")}
      </li>
    </ul>
  );
}

const UNITS: Record<string, string> = {
  soil_moisture: "%",
  soil_temp: "°C",
  electrical_conductivity: "µS/cm",
  air_temp: "°C",
  air_rh: "%",
  rain_depth: "mm",
  wind_speed: "m/s",
  wind_dir: "°",
  solar_rad: "W/m²",
};

function ElementCard({ org, e, live, detail, onClose }: { org: string; e: Element; live?: Live; detail: SiteDetail; onClose: () => void }) {
  const Icon = KIND_ICON[e.kind];
  const rd = readingsOf(live, e.id);
  const dev = detail.devices.find((d) => d.id === e.deviceId);
  const err = live?.elements[e.id]?.error;
  return (
    <div className="space-y-2 rounded-xl border bg-card p-4 shadow-xs">
      <div className="flex items-center gap-2">
        <Icon className="size-4" style={{ color: KIND_COLOR[e.kind] }} />
        <h3 className="font-semibold">{e.name}</h3>
        <button type="button" onClick={onClose} className="ml-auto text-xs text-muted-foreground hover:text-foreground">
          {t("common.close")}
        </button>
      </div>
      <p className="text-xs text-muted-foreground">
        {t(`irrigation.kind.${e.kind}`)}
        {dev && ` · ${dev.label}`}
        {e.kind === "valve" && e.config.channel !== undefined && ` · #${e.config.channel}`}
      </p>
      {err && <p className="text-xs text-destructive">{err}</p>}
      {rd.length > 0 ? (
        <table className="w-full text-xs">
          <tbody>
            {rd.map((r) => (
              <tr key={r.sensorId} className="border-t">
                <td className="py-1 pr-2 text-muted-foreground">
                  {r.name ?? r.type}
                  {r.depth !== null && ` · ${r.depth} cm`}
                </td>
                <td className="py-1 text-right font-medium tabular-nums">
                  {r.pct !== null && r.type === "soil_moisture_raw" ? `${fmtNumber(r.pct, { maximumFractionDigits: 1 })}% ` : ""}
                  {r.v === null ? "—" : `${fmtNumber(r.v, { maximumFractionDigits: 2 })} ${UNITS[r.type] ?? ""}`}
                  {r.litersLastHour !== undefined && <span className="block text-muted-foreground">{fmtNumber(r.litersLastHour, { maximumFractionDigits: 0 })} L/h</span>}
                </td>
                <td className="py-1 pl-2 text-right text-muted-foreground">{fmtAgo(r.t)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="text-xs text-muted-foreground">{e.deviceId ? t("irrigation.noReadings") : (["sprinkler", "pump", "tank", "source", "valve"] as string[]).includes(e.kind) ? t("irrigation.assetOnly") : t("irrigation.unboundHint")}</p>
      )}
      {e.kind === "soil" && rd.some((r) => r.type === "soil_moisture_raw" && r.pct === null) && <p className="text-xs text-muted-foreground">{t("irrigation.rawHint")}</p>}
      {e.assetId && (
        <Link to="/$org/devices" params={{ org }} search={{ tab: "assets" }} className="text-xs text-primary hover:underline">
          {t("irrigation.openAsset")}
        </Link>
      )}
    </div>
  );
}

function WeatherCard({ e, live }: { e: Element; live?: Live }) {
  const rd = readingsOf(live, e.id).filter((r) => r.v !== null);
  return (
    <Panel title={e.name}>
      {rd.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t("irrigation.noReadings")}</p>
      ) : (
        <dl className="grid grid-cols-2 gap-2 text-sm">
          {rd.map((r) => (
            <div key={r.sensorId} className="rounded-lg bg-muted/50 p-2">
              <dt className="text-xs text-muted-foreground">{t(`irrigation.weather.${r.type as "air_temp"}`)}</dt>
              <dd className="font-semibold tabular-nums">
                {fmtNumber(r.v!, { maximumFractionDigits: 1 })} <span className="text-xs font-normal">{UNITS[r.type] ?? ""}</span>
              </dd>
            </div>
          ))}
        </dl>
      )}
    </Panel>
  );
}
