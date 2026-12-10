import { useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { Building2, GripVertical, Pencil, Plus, RotateCcw, Trash2, Upload, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import {
  chartCatalogQuery,
  chartDataQuery,
  defaultLayout,
  familyOf,
  loadGrid,
  loadMyLayout,
  newChartId,
  saveGrid,
  saveMyLayout,
  sensorColor,
  type ChartDef,
  type ChartItem,
  type ChartLayout,
  type ChartSeries,
  type ChartsApp,
  type GridPrefs,
} from "@/lib/charts-board";
import { ChartGroup, ChartToolbar, GroupChart } from "./ChartGroup";
import { useChartGroup } from "./group-context";
import { MIME_SERIES, type Trace } from "./SignalChart";

// The Charts tab of the Energy and Water Centers (DECISIONS.md D47): one chart per asset with all
// its readings (each sensor_type one color everywhere; mixed units are each fitted to the height),
// in a grid of N columns x M rows per screen. The time window and the sensor-type chips stay on top
// while the grid scrolls: picking current_i_avg there shows only that, on every asset's chart --
// the way to compare assets. Each chart's own chips filter just that chart.
//
// Anyone can rearrange it for themselves (kept in their browser): drag a chart by its title bar to
// move it, drag a sensor chip onto another chart to add it there (or onto "new chart"), Edit to
// rename/remove. Org owners/admins (and manager teams) can publish their arrangement as the
// organization's layout -- what everyone without their own sees. Each chart loads when it scrolls
// into view and re-asks for detail when zoomed.

const SPANS: { ms: number; key: "6h" | "24h" | "7d" | "30d" }[] = [
  { ms: 6 * 3_600_000, key: "6h" },
  { ms: 24 * 3_600_000, key: "24h" },
  { ms: 7 * 86_400_000, key: "7d" },
  { ms: 30 * 86_400_000, key: "30d" },
];
const MIME_CHART = "application/x-zc8-chart";
const CARD_CHROME = 64; // card padding + title + chip line, px
const MIN_CHART = 110;
const pairKey = (i: ChartItem) => `${i.d}|${i.s}`;
const has = (e: DragEvent, mime: string) => Array.from(e.dataTransfer.types).includes(mime);

function useSeen<T extends Element>() {
  const ref = useRef<T>(null);
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (seen || !el) return;
    const io = new IntersectionObserver(
      ([e]) => {
        if (e?.isIntersecting) {
          setSeen(true);
          io.disconnect();
        }
      },
      { rootMargin: "300px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [seen]);
  return [ref, seen] as const;
}

function useViewport() {
  const [v, setV] = useState(() => ({ w: window.innerWidth, h: window.innerHeight }));
  useEffect(() => {
    const on = () => setV({ w: window.innerWidth, h: window.innerHeight });
    window.addEventListener("resize", on);
    return () => window.removeEventListener("resize", on);
  }, []);
  return v;
}

export function ChartsBoard({
  app,
  org,
  team,
  canEdit,
  saved,
  onSave,
}: {
  app: ChartsApp;
  org: string;
  team?: string;
  canEdit: boolean; // may publish the organization's layout
  saved?: ChartLayout;
  onSave: (layout: ChartLayout) => Promise<unknown>;
}) {
  const { data: cat, error } = useQuery(chartCatalogQuery(app, org, team));
  const [span, setSpan] = useState(SPANS[1]!.ms);
  const [now, setNow] = useState(() => Math.floor(Date.now() / 60_000) * 60_000);
  useEffect(() => {
    const id = setInterval(() => setNow(Math.floor(Date.now() / 60_000) * 60_000), 60_000);
    return () => clearInterval(id);
  }, []);
  const [mine, setMine] = useState<ChartLayout | null>(() => loadMyLayout(app, org, team));
  const [grid, setGrid] = useState<GridPrefs>(() => loadGrid(app));
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const vp = useViewport();
  const top = useRef<HTMLDivElement>(null);
  const [topH, setTopH] = useState(120);
  useEffect(() => {
    const el = top.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setTopH(Math.ceil(e!.contentRect.height) + 16));
    ro.observe(el);
    return () => ro.disconnect();
  }, [cat]);

  const valid = useMemo(() => new Set(cat?.sensors.map((s) => `${s.deviceId}|${s.sensorType}`) ?? []), [cat]);
  const labels = useMemo(() => new Map(cat?.devices.map((d) => [d.deviceId, d.label]) ?? []), [cat]);
  const units = useMemo(() => new Map(cat?.sensors.map((s) => [s.sensorType, s.unit]) ?? []), [cat]);
  const orgLayout = useMemo(() => (saved?.length ? saved : cat ? defaultLayout(cat) : []), [saved, cat]);
  // Series of devices the viewer can't see (or that left the registry) are dropped, not shown empty.
  const layout = useMemo(() => (mine ?? orgLayout).map((c) => ({ ...c, items: c.items.filter((i) => valid.has(pairKey(i))) })), [mine, orgLayout, valid]);
  const full = useMemo<[number, number]>(() => [now - span, now], [now, span]);

  // Grid: the chosen columns (fewer on narrow screens); chart height from rows per screen.
  const cols = Math.max(1, Math.min(grid.cols, vp.w < 640 ? 1 : vp.w < 1024 ? 2 : vp.w < 1400 ? 3 : grid.cols));
  const avail = vp.h - topH - 24;
  const rows = grid.rows === "auto" ? Math.max(2, Math.min(7, Math.floor(avail / (MIN_CHART + CARD_CHROME + 16)))) : grid.rows;
  const chartH = Math.max(80, Math.floor((avail - 16 * (rows - 1)) / rows) - CARD_CHROME);

  if (error) return <p className="text-sm text-destructive">{(error as Error).message}</p>;
  if (!cat) return <div className="h-64 animate-pulse rounded-xl bg-muted" />;
  if (!cat.devices.length) return <div className="rounded-xl border border-dashed bg-card p-6 text-sm text-muted-foreground">{t("chartsBoard.noDevices")}</div>;

  // ------------------------------------------------------------ edits (this viewer's layout)
  const edit = (fn: (l: ChartLayout) => ChartLayout) => {
    const next = fn(layout.map((c) => ({ ...c, items: [...c.items] })));
    setMine(next);
    saveMyLayout(app, org, team, next);
  };
  const addItems = (items: ChartItem[], to: string | "new") =>
    edit((l) => {
      if (to === "new") return [...l, { id: newChartId(), title: items.map((i) => i.s).join(", "), items }];
      return l.map((c) => {
        if (c.id !== to) return c;
        const add = items.filter((i) => !c.items.some((x) => pairKey(x) === pairKey(i)));
        return { ...c, items: [...c.items, ...add].slice(0, 40) };
      });
    });
  const moveChart = (id: string, before: string) =>
    edit((l) => {
      const c = l.find((x) => x.id === id);
      if (!c || id === before) return l;
      const rest = l.filter((x) => x.id !== id);
      const at = rest.findIndex((x) => x.id === before);
      rest.splice(at < 0 ? rest.length : at, 0, c);
      return rest;
    });
  const onDrop = (e: DragEvent, target: string | "new") => {
    const chart = e.dataTransfer.getData(MIME_CHART);
    if (chart && target !== "new") return moveChart(chart, target);
    const series = e.dataTransfer.getData(MIME_SERIES);
    if (!series) return;
    try {
      const p = JSON.parse(series) as { from: string; items: ChartItem[] };
      if (p.from !== target) addItems(p.items, target);
    } catch {
      /* not ours */
    }
  };
  const setGridPrefs = (g: GridPrefs) => {
    setGrid(g);
    saveGrid(app, g);
  };
  async function publish() {
    setBusy(true);
    setMsg(null);
    try {
      await onSave(layout.map((c) => ({ id: c.id, ...(c.title ? { title: c.title.slice(0, 120) } : {}), items: c.items })));
      setMine(null);
      saveMyLayout(app, org, team, null);
      setMsg({ ok: true, text: t("chartsBoard.published") });
    } catch (err) {
      setMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  }

  const sel = "rounded border bg-background px-1.5 py-1 text-xs";
  return (
    <ChartGroup full={full} minSpan={5 * 60_000}>
      <div ref={top} className="sticky top-0 z-20 -mx-1 mb-4 space-y-2 border-b bg-background/95 px-1 pb-2 pt-2 backdrop-blur supports-[backdrop-filter]:bg-background/80">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex rounded-md border p-0.5" role="group" aria-label={t("chartsBoard.window")}>
            {SPANS.map((s) => (
              <button
                key={s.key}
                type="button"
                aria-pressed={span === s.ms}
                onClick={() => setSpan(s.ms)}
                className={cn("rounded px-2.5 py-1 text-xs", span === s.ms ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-muted")}
              >
                {t(`chartsBoard.span.${s.key}`)}
              </button>
            ))}
          </div>
          <ChartToolbar />
          <label className="flex items-center gap-1 text-xs text-muted-foreground">
            {t("chartsBoard.cols")}
            <select className={sel} value={grid.cols} onChange={(e) => setGridPrefs({ ...grid, cols: Number(e.target.value) })}>
              {[1, 2, 3, 4, 5, 6].map((n) => (
                <option key={n}>{n}</option>
              ))}
            </select>
          </label>
          <label className="flex items-center gap-1 text-xs text-muted-foreground">
            {t("chartsBoard.rows")}
            <select className={sel} value={String(grid.rows)} onChange={(e) => setGridPrefs({ ...grid, rows: e.target.value === "auto" ? "auto" : Number(e.target.value) })}>
              <option value="auto">{t("chartsBoard.rowsAuto", { n: rows })}</option>
              {[2, 3, 4, 5, 6, 7, 8].map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </label>
          <div className="ml-auto flex flex-wrap items-center gap-2">
            <span className="text-xs text-muted-foreground">{mine ? t("chartsBoard.mine") : saved?.length ? t("chartsBoard.orgs") : t("chartsBoard.standard")}</span>
            <Button size="sm" variant={editing ? "default" : "outline"} onClick={() => setEditing(!editing)}>
              <Pencil className="size-4" /> {editing ? t("chartsBoard.done") : t("chartsBoard.edit")}
            </Button>
            {mine && (
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  setMine(null);
                  saveMyLayout(app, org, team, null);
                }}
                title={t("chartsBoard.resetHelp")}
              >
                <RotateCcw className="size-4" /> {t("chartsBoard.reset")}
              </Button>
            )}
            {editing && (
              <Button size="sm" variant="outline" onClick={() => edit(() => defaultLayout(cat))}>
                <Building2 className="size-4" /> {t("chartsBoard.perAsset")}
              </Button>
            )}
            {canEdit && mine && (
              <Button size="sm" onClick={() => void publish()} disabled={busy} title={t("chartsBoard.publishHelp")}>
                <Upload className="size-4" /> {t("chartsBoard.publish")}
              </Button>
            )}
          </div>
        </div>
        {msg && <p className={cn("text-xs", msg.ok ? "text-emerald-700 dark:text-emerald-400" : "text-destructive")}>{msg.text}</p>}
        <GlobalFilter layout={layout} />
      </div>

      {editing && <p className="mb-3 text-xs text-muted-foreground">{t("chartsBoard.editHelp")}</p>}

      <div className="grid gap-4" style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}>
        {layout
          .filter((c) => editing || c.items.length > 0)
          .map((c) => (
            <ChartCard
              key={c.id}
              app={app}
              org={org}
              team={team}
              chart={c}
              labels={labels}
              units={units}
              editing={editing}
              height={chartH}
              onDrop={(e) => onDrop(e, c.id)}
              onRename={(title) => edit((l) => l.map((x) => (x.id === c.id ? { ...x, title } : x)))}
              onRemove={() => edit((l) => l.filter((x) => x.id !== c.id))}
              onRemoveItem={(item) => edit((l) => l.map((x) => (x.id === c.id ? { ...x, items: x.items.filter((i) => pairKey(i) !== pairKey(item)) } : x)))}
            />
          ))}
        <NewChartZone onDrop={(e) => onDrop(e, "new")} onAdd={() => edit((l) => [...l, { id: newChartId(), title: t("chartsBoard.newTitle"), items: [] }])} editing={editing} />
      </div>
    </ChartGroup>
  );
}

function NewChartZone({ onDrop, onAdd, editing }: { onDrop: (e: DragEvent) => void; onAdd: () => void; editing: boolean }) {
  const [over, setOver] = useState(false);
  return (
    <div
      onDragOver={(e) => {
        if (!has(e, MIME_SERIES)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "copy";
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setOver(false);
        onDrop(e);
      }}
      className={cn("flex min-h-24 flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed p-4 text-center text-xs text-muted-foreground", over && "border-primary bg-primary/5 text-foreground")}
    >
      {t("chartsBoard.dropNew")}
      {editing && (
        <Button size="sm" variant="outline" onClick={onAdd}>
          <Plus className="size-4" /> {t("chartsBoard.addChart")}
        </Button>
      )}
    </div>
  );
}

// The page-wide filter: every sensor type on the board; picking some shows only those everywhere.
function GlobalFilter({ layout }: { layout: ChartLayout }) {
  const g = useChartGroup();
  const types = useMemo(() => {
    const n = new Map<string, number>();
    for (const c of layout) for (const s of new Set(c.items.map((i) => i.s))) n.set(s, (n.get(s) ?? 0) + 1);
    return [...n].sort((a, b) => familyOf(a[0]).localeCompare(familyOf(b[0])) || a[0].localeCompare(b[0]));
  }, [layout]);
  if (types.length < 2) return null;
  const hidden = g.filter.length ? layout.filter((c) => c.items.length && !c.items.some((i) => g.filter.includes(i.s))).length : 0;
  return (
    <div className="flex items-start gap-2">
      <span className="shrink-0 pt-0.5 text-xs font-medium">{t("chartsBoard.filterAll")}</span>
      <div className="flex max-h-[3.75rem] flex-1 flex-wrap gap-1 overflow-y-auto">
        {types.map(([s, n]) => {
          const on = g.filter.includes(s);
          return (
            <button
              key={s}
              type="button"
              aria-pressed={on}
              onClick={() => g.toggleFilter(s)}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] transition-colors",
                on ? "border-foreground/50 bg-muted font-medium text-foreground" : "text-muted-foreground hover:bg-muted hover:text-foreground",
                g.filter.length > 0 && !on && "opacity-50",
              )}
            >
              <span className="inline-block size-2 rounded-full" style={{ background: sensorColor(s) }} />
              {s} <span className="opacity-60">{n}</span>
            </button>
          );
        })}
      </div>
      {g.filter.length > 0 && (
        <span className="flex shrink-0 items-center gap-2 pt-0.5 text-xs text-muted-foreground">
          {hidden > 0 && <span>{t("chartsBoard.hidden", { n: hidden })}</span>}
          <button type="button" className="inline-flex items-center gap-1 hover:text-foreground" onClick={g.clearFilter}>
            <X className="size-3" /> {t("chartsBoard.clear")}
          </button>
        </span>
      )}
    </div>
  );
}

function pointsOf(list: ChartSeries[] | undefined, i: ChartItem) {
  return list?.find((x) => x.d === i.d && x.s === i.s)?.points ?? [];
}

function ChartCard({
  app,
  org,
  team,
  chart,
  labels,
  units,
  editing,
  height,
  onDrop,
  onRename,
  onRemove,
  onRemoveItem,
}: {
  app: ChartsApp;
  org: string;
  team?: string;
  chart: ChartDef;
  labels: Map<string, string>;
  units: Map<string, string | null>;
  editing: boolean;
  height: number;
  onDrop: (e: DragEvent) => void;
  onRename: (title: string) => void;
  onRemove: () => void;
  onRemoveItem: (i: ChartItem) => void;
}) {
  const g = useChartGroup();
  const [ref, seen] = useSeen<HTMLElement>();
  const [over, setOver] = useState(false);
  const { data: baseData, isFetching } = useQuery(chartDataQuery(app, org, team, chart.items, g.full[0], g.full[1], seen));
  // Zoomed well in: ask for the visible window at a finer resolution (D47 dynamic detail).
  const detailOn = g.zoomed && g.settled[1] - g.settled[0] < (g.full[1] - g.full[0]) / 3;
  const { data: detail } = useQuery(chartDataQuery(app, org, team, chart.items, g.settled[0], g.settled[1], seen && detailOn));
  const multiDevice = new Set(chart.items.map((i) => i.d)).size > 1;
  const traces = useMemo<Trace[]>(
    () =>
      chart.items.map((i) => {
        const b = pointsOf(baseData?.series, i);
        const d = detailOn ? pointsOf(detail?.series, i) : [];
        const pts = d.length ? [...b.filter((p) => p[0] < g.settled[0]), ...d, ...b.filter((p) => p[0] > g.settled[1])] : b;
        const one = chart.items.length === 1;
        const unit = units.get(i.s) ?? undefined;
        return {
          key: i.s,
          label: multiDevice ? `${labels.get(i.d) ?? i.d.slice(0, 8)} · ${i.s}` : i.s,
          color: sensorColor(i.s),
          unit,
          scale: unit ?? familyOf(i.s),
          dash: multiDevice && chart.items.findIndex((x) => x.s === i.s) !== chart.items.indexOf(i),
          x: Float64Array.from(pts, (p) => p[0]),
          y: Float64Array.from(pts, (p) => p[1]),
          ...(one ? { lo: Float64Array.from(pts, (p) => p[2]), hi: Float64Array.from(pts, (p) => p[3]), kind: "area" as const } : {}),
        };
      }),
    [chart.items, baseData, detail, detailOn, g.settled, labels, units, multiDevice],
  );
  const unitSet = new Set(chart.items.map((i) => units.get(i.s) ?? familyOf(i.s)));
  const unit = unitSet.size === 1 ? (units.get(chart.items[0]?.s ?? "") ?? undefined) : undefined;
  const filteredOut = !editing && g.filter.length > 0 && !chart.items.some((i) => g.filter.includes(i.s));
  if (filteredOut) return null;
  const empty = baseData && traces.every((tr) => tr.x.length === 0);
  const dragData = (key: string) => JSON.stringify({ from: chart.id, items: chart.items.filter((i) => i.s === key) });

  return (
    <section
      ref={ref}
      onDragOver={(e) => {
        if (!has(e, MIME_SERIES) && !has(e, MIME_CHART)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = has(e, MIME_CHART) ? "move" : "copy";
        setOver(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setOver(false);
        onDrop(e);
      }}
      className={cn("min-w-0 rounded-xl border bg-card p-2 shadow-xs transition-shadow", over && "ring-2 ring-primary")}
    >
      <header
        draggable={!editing}
        onDragStart={(e) => {
          e.dataTransfer.effectAllowed = "move";
          e.dataTransfer.setData(MIME_CHART, chart.id);
          e.dataTransfer.setData("text/plain", chart.title ?? chart.id);
        }}
        className={cn("mb-1 flex items-center gap-1.5", !editing && "cursor-grab active:cursor-grabbing")}
        title={editing ? undefined : t("chartsBoard.reorder")}
      >
        <GripVertical className="size-3.5 shrink-0 text-muted-foreground" />
        {editing ? (
          <>
            <input value={chart.title ?? ""} onChange={(e) => onRename(e.target.value)} aria-label={t("chartsBoard.chartTitle")} className="min-w-0 flex-1 rounded border bg-background px-2 py-0.5 text-sm font-semibold" />
            <button type="button" onClick={onRemove} className="text-muted-foreground hover:text-destructive" aria-label={t("chartsBoard.removeChart")}>
              <Trash2 className="size-4" />
            </button>
          </>
        ) : (
          <h3 className="min-w-0 flex-1 truncate text-sm font-semibold" title={chart.title}>
            {chart.title || chart.items.map((i) => i.s).join(", ")}
            {unit && <span className="ml-1 font-normal text-muted-foreground">({unit})</span>}
          </h3>
        )}
        {isFetching && <span className="size-2 shrink-0 animate-pulse rounded-full bg-primary" aria-hidden />}
      </header>
      {editing && (
        <div className="mb-1 flex max-h-16 flex-wrap gap-1 overflow-y-auto">
          {chart.items.length === 0 && <span className="text-xs text-muted-foreground">{t("chartsBoard.dropHere")}</span>}
          {chart.items.map((i) => (
            <span key={pairKey(i)} className="inline-flex items-center gap-1 rounded-full border bg-background px-2 py-0.5 text-[11px]">
              <span className="inline-block size-2 rounded-full" style={{ background: sensorColor(i.s) }} />
              {multiDevice ? `${labels.get(i.d) ?? ""} · ${i.s}` : i.s}
              <button type="button" onClick={() => onRemoveItem(i)} className="text-muted-foreground hover:text-destructive" aria-label={t("chartsBoard.removeSeries")}>
                <X className="size-3" />
              </button>
            </span>
          ))}
        </div>
      )}
      {!seen || !baseData ? (
        <div className="animate-pulse rounded bg-muted/60" style={{ height: height + 24 }} />
      ) : empty ? (
        <p className="flex items-center justify-center text-xs text-muted-foreground" style={{ height: height + 24 }}>
          {t("chartsBoard.noData")}
        </p>
      ) : (
        <GroupChart traces={traces} unit={unit} time showX height={height} legend={!editing} chipsCompact chipDragData={dragData} normalize />
      )}
    </section>
  );
}
