import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Building2, CalendarDays, ChevronRight, Cpu, DoorOpen, Layers, MapPinned, MonitorSmartphone, Pencil, Plus, Rows3, Settings, Trees } from "lucide-react";
import { BUILDING_METRICS, band, type BuildingMetric, type BuildingMetricKey } from "@zc8/types";
import {
  addDays,
  bookingNow,
  bookingsQuery,
  childrenOf,
  computersQuery,
  deviceValue,
  fmtMetric,
  liveQuery,
  metricOf,
  overviewQuery,
  pathTo,
  spaceValue,
  startOfDay,
  type Live,
  type Overview,
  type Place,
  type PlaceKind,
} from "@/lib/buildings";
import type { BuildingsTab } from "@/routes/$org/buildings";
import { RoomComputers, SoftwareSearch } from "./Software";
import { RoomAgenda, ScheduleTab } from "./Schedule";
import { dateInput, parseDate, useNow } from "./helpers";
import { AccessSheet } from "./AccessSheet";
import { DevicesSheet, PlaceSheet } from "./PlaceSheets";
import { PlanPanel } from "./PlanPanel";
import { History } from "./History";
import { t, fmtDateTime } from "@/i18n";

// Smart Buildings (DECISIONS.md D40): buildings > floors > rooms/zones on the left, the selected
// space on the right -- its live comfort/occupancy/energy, its 2D plan with rooms coloured by the
// chosen metric, its children and devices. ?place= is the selection, ?metric= the plan colouring.
const KIND_ICON = {
  site: MapPinned,
  area: Trees,
  building: Building2,
  floor: Layers,
  room: DoorOpen,
  zone: Rows3,
} as const;
const HEADLINE: BuildingMetricKey[] = ["temperature", "humidity", "co2", "people", "occupied", "power"];
const TONE_TEXT = ["text-emerald-600 dark:text-emerald-400", "text-amber-600 dark:text-amber-400", "text-red-600 dark:text-red-400"] as const;

const TABS: { key: BuildingsTab; icon: typeof Building2 }[] = [
  { key: "places", icon: Building2 },
  { key: "schedule", icon: CalendarDays },
  { key: "software", icon: MonitorSmartphone },
];

export function BuildingsApp({ org, placeId, metricKey, tab, q, day }: { org: string; placeId?: string; metricKey: BuildingMetricKey; tab: BuildingsTab; q: string; day?: string }) {
  const { data: ov, error } = useQuery(overviewQuery(org));
  const { data: live } = useQuery(liveQuery(org));
  const navigate = useNavigate({ from: "/$org/buildings" });
  const qc = useQueryClient();
  const [sheet, setSheet] = useState<null | { edit: Place } | { create: { kind: PlaceKind; parentId: string | null } } | { devices: Place } | { access: true }>(null);
  const now = useNow();
  const setTab = (next: BuildingsTab) =>
    void navigate({
      search: (s) => ({ ...s, tab: next === "places" ? undefined : next }),
    });
  // Opening a room from the schedule or a search result goes to its page.
  const openPlace = (id: string) => void navigate({ search: (s) => ({ ...s, tab: undefined, place: id }) });
  const setQ = (next: string) =>
    void navigate({
      search: (s) => ({ ...s, q: next || undefined }),
      replace: true,
    });
  const dayDate = parseDate(day) ?? startOfDay(new Date(now));
  const setDay = (d: Date) =>
    void navigate({
      search: (s) => ({ ...s, day: dateInput(d) }),
      replace: true,
    });
  const metric = metricOf(metricKey);
  const go = (place?: string) => void navigate({ search: (s) => ({ ...s, place }) });
  const setMetric = (m: BuildingMetricKey) => void navigate({ search: (s) => ({ ...s, metric: m }), replace: true });
  const refresh = () => void qc.invalidateQueries({ queryKey: ["buildings", org] });

  if (error) return <p className="p-6 text-sm text-destructive">{error.message}</p>;
  if (!ov) return <div className="p-6 text-sm text-muted-foreground">…</div>;
  const sel = ov.places.find((s) => s.id === placeId);
  // D93: the tree starts at the top places (sites, buildings, outdoor areas); the overview cards are every building
  const roots = childrenOf(ov.places, null);
  const buildings = ov.places.filter((s) => s.kind === "building");

  return (
    <main className="flex min-h-0 flex-1 flex-col gap-4 p-4 md:p-6">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold">{t("apps.buildings")}</h1>
          <p className="text-sm text-muted-foreground">{t("buildings.lead")}</p>
        </div>
        <div className="flex gap-2">
          {ov.orgAdmin && (
            <button type="button" onClick={() => setSheet({ access: true })} className="inline-flex items-center gap-1 rounded-md border px-3 py-2 text-sm hover:bg-muted">
              <Settings className="size-4" /> {t("buildings.access.button")}
            </button>
          )}
          {ov.canCreate && tab === "places" && (
            <button
              type="button"
              onClick={() => setSheet({ create: { kind: "building", parentId: null } })}
              className="inline-flex items-center gap-1 rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground"
            >
              <Plus className="size-4" /> {t("buildings.newBuilding")}
            </button>
          )}
          {ov.canCreate && tab === "places" && (
            <button type="button" onClick={() => setSheet({ create: { kind: "site", parentId: null } })} className="inline-flex items-center gap-1 rounded-md border px-3 py-2 text-sm hover:bg-muted">
              <Plus className="size-4" /> {t("buildings.newSite")}
            </button>
          )}
        </div>
      </header>

      <nav role="tablist" aria-label={t("apps.buildings")} className="-mx-1 flex gap-1 overflow-x-auto border-b px-1">
        {TABS.map(({ key, icon: I }) => (
          <button
            key={key}
            role="tab"
            aria-selected={tab === key}
            onClick={() => setTab(key)}
            className={`-mb-px inline-flex shrink-0 items-center gap-1.5 border-b-2 px-3 py-2 text-sm ${tab === key ? "border-primary font-medium text-foreground" : "border-transparent text-muted-foreground hover:text-foreground"}`}
          >
            <I className="size-4" /> {t(`buildings.tabs.${key}`)}
          </button>
        ))}
      </nav>

      {tab === "schedule" && <ScheduleTab org={org} ov={ov} day={dayDate} setDay={setDay} open={openPlace} />}
      {tab === "software" && <SoftwareSearch org={org} ov={ov} live={live} q={q} setQ={setQ} open={openPlace} />}

      {tab === "places" && (
        <>
          <div role="tablist" aria-label={t("buildings.metric")} className="-mx-1 flex gap-1 overflow-x-auto px-1 pb-1">
            {BUILDING_METRICS.filter((m) => m.key !== "battery").map((m) => (
              <button
                key={m.key}
                role="tab"
                aria-selected={m.key === metricKey}
                onClick={() => setMetric(m.key)}
                className={`shrink-0 rounded-full border px-3 py-1 text-sm ${m.key === metricKey ? "border-primary bg-primary text-primary-foreground" : "bg-card hover:bg-muted"}`}
              >
                {t(`buildings.metrics.${m.key}`)}
              </button>
            ))}
          </div>

          <div className="grid min-h-0 flex-1 gap-4 lg:grid-cols-[18rem_1fr]">
            <nav aria-label={t("buildings.tree")} className="rounded-xl border bg-card p-2 shadow-xs lg:max-h-[calc(100vh-14rem)] lg:overflow-y-auto">
              <button type="button" onClick={() => go(undefined)} className={`mb-1 w-full rounded-md px-2 py-1.5 text-left text-sm font-medium ${!sel ? "bg-accent" : "hover:bg-muted"}`}>
                {t("buildings.allBuildings")}
              </button>
              {roots.length ? (
                roots.map((b) => <TreeNode key={b.id} s={b} ov={ov} live={live} metric={metric} sel={placeId} go={go} depth={0} />)
              ) : (
                <p className="p-2 text-sm text-muted-foreground">{t("buildings.none")}</p>
              )}
            </nav>

            <section className="min-w-0">
              {!sel ? (
                <AllBuildings ov={ov} live={live} buildings={buildings} go={go} />
              ) : (
                <PlaceView
                  org={org}
                  ov={ov}
                  live={live}
                  s={sel}
                  metric={metric}
                  go={go}
                  onEdit={() => setSheet({ edit: sel })}
                  onAdd={(kind) => setSheet({ create: { kind, parentId: sel.id } })}
                  onDevices={() => setSheet({ devices: sel })}
                />
              )}
            </section>
          </div>
        </>
      )}

      {sheet && "access" in sheet && <AccessSheet org={org} ov={ov} onClose={() => setSheet(null)} />}
      {sheet && "edit" in sheet && (
        <PlaceSheet
          org={org}
          ov={ov}
          place={sheet.edit}
          onClose={() => setSheet(null)}
          onSaved={(id) => {
            setSheet(null);
            refresh();
            if (!id) go(sheet.edit.parentId ?? undefined);
          }}
        />
      )}
      {sheet && "create" in sheet && (
        <PlaceSheet
          org={org}
          ov={ov}
          create={sheet.create}
          onClose={() => setSheet(null)}
          onSaved={(id) => {
            setSheet(null);
            refresh();
            if (id) go(id);
          }}
        />
      )}
      {sheet && "devices" in sheet && <DevicesSheet org={org} ov={ov} place={sheet.devices} onClose={() => setSheet(null)} />}
    </main>
  );
}

function MetricValue({ m, v, className = "" }: { m: BuildingMetric; v: number | undefined; className?: string }) {
  const b = v === undefined ? null : band(m, v);
  return <span className={`tabular-nums ${b !== null ? TONE_TEXT[b] : ""} ${className}`}>{fmtMetric(m, v, t("buildings.occupied"), t("buildings.vacant"))}</span>;
}

function TreeNode({ s, ov, live, metric, sel, go, depth }: { s: Place; ov: Overview; live: Live | undefined; metric: BuildingMetric; sel?: string; go: (id: string) => void; depth: number }) {
  const kids = childrenOf(ov.places, s.id);
  const inPath = !!sel && pathTo(ov.places, sel).some((p) => p.id === s.id);
  const [open, setOpen] = useState<boolean | null>(null);
  const isOpen = open ?? (depth === 0 || inPath);
  const Icon = KIND_ICON[s.kind];
  const v = spaceValue(s.id, metric, ov.places, ov.devices, live);
  return (
    <div>
      <div className={`group flex items-center gap-1 rounded-md pr-2 text-sm ${sel === s.id ? "bg-accent font-medium" : "hover:bg-muted"}`} style={{ paddingLeft: depth * 12 }}>
        <button
          type="button"
          aria-label={isOpen ? t("buildings.collapse") : t("buildings.expand")}
          onClick={() => setOpen(!isOpen)}
          className={`flex size-6 shrink-0 items-center justify-center ${kids.length ? "" : "invisible"}`}
        >
          <ChevronRight className={`size-3.5 transition-transform ${isOpen ? "rotate-90" : ""}`} />
        </button>
        <button type="button" onClick={() => go(s.id)} className="flex min-w-0 flex-1 items-center gap-1.5 py-1.5 text-left">
          <Icon className="size-4 shrink-0 text-muted-foreground" />
          <span className="truncate">{s.name}</span>
        </button>
        <MetricValue m={metric} v={v} className="shrink-0 text-xs" />
      </div>
      {isOpen && kids.map((k) => <TreeNode key={k.id} s={k} ov={ov} live={live} metric={metric} sel={sel} go={go} depth={depth + 1} />)}
    </div>
  );
}

function Kpis({ id, ov, live }: { id: string; ov: Overview; live: Live | undefined }) {
  return (
    <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-6">
      {HEADLINE.map((k) => {
        const m = metricOf(k);
        return (
          <div key={k} className="rounded-xl border bg-card px-3 py-2 shadow-xs">
            <div className="text-xs text-muted-foreground">{t(`buildings.metrics.${k}`)}</div>
            <MetricValue m={m} v={spaceValue(id, m, ov.places, ov.devices, live)} className="text-lg font-semibold" />
          </div>
        );
      })}
    </div>
  );
}

function AllBuildings({ ov, live, buildings, go }: { ov: Overview; live: Live | undefined; buildings: Place[]; go: (id: string) => void }) {
  if (!buildings.length)
    return (
      <div className="rounded-xl border border-dashed bg-card/50 p-8 text-center text-sm text-muted-foreground">
        <Building2 className="mx-auto mb-2 size-8" />
        <p className="font-medium text-foreground">{t("buildings.emptyTitle")}</p>
        <p className="mx-auto mt-1 max-w-md">{t("buildings.emptyHelp")}</p>
      </div>
    );
  return (
    <div className="grid gap-3 md:grid-cols-2">
      {buildings.map((b) => {
        const floors = childrenOf(ov.places, b.id).filter((s) => s.kind === "floor");
        const rooms = ov.places.filter((s) => (s.kind === "room" || s.kind === "zone") && pathTo(ov.places, s.id)[0]?.id === b.id);
        const occ = metricOf("occupied");
        const occupied = rooms.filter((r) => (spaceValue(r.id, occ, ov.places, ov.devices, live) ?? 0) > 0).length;
        return (
          <button
            key={b.id}
            type="button"
            onClick={() => go(b.id)}
            className="flex flex-col gap-3 rounded-xl border bg-card p-4 text-left shadow-xs transition-colors hover:border-primary/40 hover:bg-accent/40"
          >
            <div className="flex items-center gap-2">
              <Building2 className="size-5 text-muted-foreground" />
              <span className="flex-1 truncate font-semibold">{b.name}</span>
              <span className="text-xs text-muted-foreground">
                {t("buildings.floorsRooms", {
                  f: floors.length,
                  r: rooms.length,
                })}
              </span>
            </div>
            <div className="grid grid-cols-3 gap-2 text-sm">
              {(["temperature", "co2", "people"] as const).map((k) => (
                <div key={k}>
                  <div className="text-xs text-muted-foreground">{t(`buildings.metrics.${k}`)}</div>
                  <MetricValue m={metricOf(k)} v={spaceValue(b.id, metricOf(k), ov.places, ov.devices, live)} className="font-medium" />
                </div>
              ))}
            </div>
            {rooms.length > 0 && (
              <div>
                <div className="mb-1 flex justify-between text-xs text-muted-foreground">
                  <span>{t("buildings.roomsOccupied")}</span>
                  <span className="tabular-nums">
                    {occupied}/{rooms.length}
                  </span>
                </div>
                <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                  <div className="h-full bg-sky-500" style={{ width: `${(occupied / rooms.length) * 100}%` }} />
                </div>
              </div>
            )}
          </button>
        );
      })}
    </div>
  );
}

function PlaceView({
  org,
  ov,
  live,
  s,
  metric,
  go,
  onEdit,
  onAdd,
  onDevices,
}: {
  org: string;
  ov: Overview;
  live: Live | undefined;
  s: Place;
  metric: BuildingMetric;
  go: (id?: string) => void;
  onEdit: () => void;
  onAdd: (k: PlaceKind) => void;
  onDevices: () => void;
}) {
  const path = pathTo(ov.places, s.id);
  const kids = childrenOf(ov.places, s.id);
  const own = ov.devices.filter((d) => d.assetId === s.id);
  // The plan to show: this space's own (building/floor), else -- for a room -- its parent floor's.
  const planHost = s.kind === "building" || s.kind === "floor" ? s : path.at(-2);
  const plan = planHost ? ov.plans.find((p) => p.assetId === planHost.id) : undefined;
  const addKinds: PlaceKind[] = ({ site: ["building", "area"], building: ["floor", "room", "zone", "area"], floor: ["room", "zone"], area: ["zone", "area"], room: [], zone: [] } as Record<PlaceKind, PlaceKind[]>)[s.kind];
  const [hours, setHours] = useState(24);
  const isRoom = s.space; // a space (room, zone or outdoor area, D94): agenda and PCs
  const now = useNow();
  const today = startOfDay(new Date(now));
  const { data: agenda } = useQuery({
    ...bookingsQuery(org, today, addDays(today, 7), { space: s.id }),
    enabled: isRoom,
  });
  const { data: pcs } = useQuery({ ...computersQuery(org), enabled: isRoom });
  const facts = useMemo(
    () =>
      [
        s.level !== null && s.kind === "floor" ? t("buildings.levelN", { n: s.level }) : null,
        s.areaM2 ? `${s.areaM2} m²` : null,
        s.capacity ? t("buildings.capacityN", { n: s.capacity }) : null,
        s.use ? t(`buildings.uses.${s.use as "other"}`) : null,
        s.teamId ? ov.teams.find((tm) => tm.id === s.teamId)?.name : null,
      ].filter(Boolean),
    [s, ov.teams],
  );

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <nav className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
            {path.slice(0, -1).map((p) => (
              <span key={p.id} className="flex items-center gap-1">
                <button type="button" onClick={() => go(p.id)} className="hover:text-foreground hover:underline">
                  {p.name}
                </button>
                <ChevronRight className="size-3" />
              </span>
            ))}
          </nav>
          <h2 className="truncate text-lg font-semibold">{s.name}</h2>
          <p className="text-xs text-muted-foreground">{[t(`buildings.kind.${s.kind}`), ...facts].join(" · ")}</p>
        </div>
        {s.canEdit && (
          <div className="flex flex-wrap gap-2">
            {addKinds.map((k) => (
              <button key={k} type="button" onClick={() => onAdd(k)} className="inline-flex items-center gap-1 rounded-md border px-2.5 py-1.5 text-sm hover:bg-muted">
                <Plus className="size-3.5" /> {t(`buildings.kind.${k}`)}
              </button>
            ))}
            <button type="button" onClick={onDevices} className="inline-flex items-center gap-1 rounded-md border px-2.5 py-1.5 text-sm hover:bg-muted">
              <Cpu className="size-3.5" /> {t("buildings.devices")}
            </button>
            <button type="button" onClick={onEdit} className="inline-flex items-center gap-1 rounded-md border px-2.5 py-1.5 text-sm hover:bg-muted">
              <Pencil className="size-3.5" /> {t("common.edit")}
            </button>
          </div>
        )}
      </div>

      <Kpis id={s.id} ov={ov} live={live} />

      {planHost && (plan || planHost.canEdit) && (
        <PlanPanel key={planHost.id} org={org} ov={ov} live={live} host={planHost} plan={plan} metric={metric} selected={s.id === planHost.id ? null : s.id} go={go} />
      )}

      {kids.length > 0 && (
        <div>
          <h3 className="mb-2 text-sm font-semibold uppercase tracking-wide text-muted-foreground">{s.kind === "building" ? t("buildings.floorsAndPlaces") : t("buildings.rooms")}</h3>
          <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
            {kids.map((k) => {
              const Icon = KIND_ICON[k.kind];
              const v = spaceValue(k.id, metric, ov.places, ov.devices, live);
              const people = spaceValue(k.id, metricOf("people"), ov.places, ov.devices, live);
              return (
                <button
                  key={k.id}
                  type="button"
                  onClick={() => go(k.id)}
                  className="flex items-center gap-3 rounded-xl border bg-card p-3 text-left shadow-xs hover:border-primary/40 hover:bg-accent/40"
                >
                  <Icon className="size-5 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium">{k.name}</span>
                    <span className="block truncate text-xs text-muted-foreground">
                      {k.kind === "floor"
                        ? t("buildings.roomsN", {
                            n: childrenOf(ov.places, k.id).length,
                          })
                        : k.capacity
                          ? people !== undefined
                            ? t("buildings.peopleOf", {
                                n: Math.round(people),
                                c: k.capacity,
                              })
                            : t("buildings.capacityN", { n: k.capacity })
                          : t(`buildings.kind.${k.kind}`)}
                    </span>
                  </span>
                  <MetricValue m={metric} v={v} className="text-sm font-semibold" />
                </button>
              );
            })}
          </div>
        </div>
      )}

      {isRoom && <RoomComputers org={org} ov={ov} room={s} computers={pcs ?? []} booking={bookingNow(agenda, s.id, now)} live={live} />}
      {isRoom && <RoomAgenda org={org} ov={ov} room={s} list={agenda} />}

      {metric.agg !== "any" && <History org={org} place={s.id} metric={metric} hours={hours} setHours={setHours} ov={ov} />}

      <div>
        <h3 className="mb-2 text-sm font-semibold uppercase tracking-wide text-muted-foreground">
          {t("buildings.devicesHere")} <span className="font-normal normal-case">({own.length})</span>
        </h3>
        {own.length ? (
          <div className="overflow-x-auto rounded-xl border bg-card shadow-xs">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs text-muted-foreground">
                  <th className="px-3 py-2 font-normal">{t("buildings.device")}</th>
                  <th className="px-3 py-2 font-normal">{t("buildings.readings")}</th>
                  <th className="px-3 py-2 font-normal">{t("buildings.lastSeen")}</th>
                </tr>
              </thead>
              <tbody>
                {own.map((d) => {
                  const l = live?.[d.id];
                  const vals = BUILDING_METRICS.map((m) => ({
                    m,
                    v: deviceValue(d, m, live),
                  })).filter((x) => x.v !== undefined);
                  return (
                    <tr key={d.id} className="border-t align-top">
                      <td className="px-3 py-2">
                        <span className="font-medium uppercase">{d.model}</span> <span className="text-muted-foreground">{d.label}</span>{d.via && <span className="block text-xs text-muted-foreground">{t("buildings.atPoint", { name: d.via })}</span>}
                      </td>
                      <td className="px-3 py-2">
                        {vals.length ? (
                          <span className="flex flex-wrap gap-x-3 gap-y-0.5">
                            {vals.map(({ m, v }) => (
                              <span key={m.key} className="whitespace-nowrap">
                                <span className="text-muted-foreground">{t(`buildings.metrics.${m.key}`)}</span> <MetricValue m={m} v={v} />
                              </span>
                            ))}
                          </span>
                        ) : (
                          <span className="text-muted-foreground">{t("buildings.noRecent")}</span>
                        )}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2 text-muted-foreground">{l ? fmtDateTime(l.lastSeen) : "—"}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="rounded-xl border border-dashed p-4 text-sm text-muted-foreground">{s.canEdit ? t("buildings.noDevicesHereEdit") : t("buildings.noDevicesHere")}</p>
        )}
      </div>
    </div>
  );
}
