import { useState, type DragEvent, type ReactNode } from "react";
import { useTeamSlice } from "@/lib/team-search";
import { useBreakpoint } from "@/lib/breakpoint";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { GripVertical, LayoutGrid, Plus, RotateCcw, Save, Trash2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { AssetFilter } from "@/components/dashboard/AssetFilter";
import { PartState } from "@/components/dashboard/PartState";
import {
  DEFAULT_LAYOUT,
  WIDGET_KINDS,
  ENERGY_NEEDS,
  energyAssetsQuery,
  partsOf,
  saveEnergySettings,
  useEnergyData,
  type EnergyParts,
  type EnergyOverview,
  type EnergyWidget,
  type WidgetKind,
} from "@/lib/energy";
import { t } from "@/i18n";
import { AlarmsPanel, ConsumptionChart, CostPanel, DemandChart, DemandTodayChart, KpiRow, QualityTable, SectorsDonut } from "./widgets";

// The Energy Center overview as an editable board (DECISIONS.md D23). Each widget has a width (of
// 12 columns) and an optional asset filter: a filtered widget asks the API for just those assets'
// meters (GET /energy/overview?assets=...), so e.g. one consumption chart can show "Building H"
// next to another for the whole campus. Owners/admins edit: drag to reorder, resize, filter, add,
// remove -- saved for the whole org (energy settings `layout`).

// Widths per screen size (DECISIONS.md D23): span is the xl width; spans.lg / spans["2xl"] the widths on
// lg (1024+) and 2xl (1536+) screens, defaulting from it. Below lg every widget is full width.
type Size = "lg" | "xl" | "2xl";
const SIZES: Size[] = ["lg", "xl", "2xl"];
const SPANS: Record<Size, number[]> = { lg: [3, 4, 6, 8, 12], xl: [3, 4, 5, 6, 8, 12], "2xl": [2, 3, 4, 5, 6, 8, 12] };
// Static class names (Tailwind only sees whole strings).
const CLS: Record<Size, Record<number, string>> = {
  lg: { 3: "lg:col-span-3", 4: "lg:col-span-4", 6: "lg:col-span-6", 8: "lg:col-span-8", 12: "lg:col-span-12" },
  xl: { 3: "xl:col-span-3", 4: "xl:col-span-4", 5: "xl:col-span-5", 6: "xl:col-span-6", 8: "xl:col-span-8", 12: "xl:col-span-12" },
  "2xl": { 2: "2xl:col-span-2", 3: "2xl:col-span-3", 4: "2xl:col-span-4", 5: "2xl:col-span-5", 6: "2xl:col-span-6", 8: "2xl:col-span-8", 12: "2xl:col-span-12" },
};
// The board's width while designing for a size (that breakpoint minus the page padding).
const DESIGN_WIDTH: Record<Size, string> = { lg: "976px", xl: "1232px", "2xl": "max(100%, 1488px)" };

const nearest = (list: number[], n: number) => list.reduce((a, b) => (Math.abs(b - n) < Math.abs(a - n) ? b : a));
function spanAt(w: EnergyWidget, size: Size): number {
  if (size === "xl") return w.span;
  if (size === "lg") return w.spans?.lg ?? (w.span >= 7 ? 12 : 6);
  return w.spans?.["2xl"] ?? w.span;
}
const spanClasses = (w: EnergyWidget) => SIZES.map((sz) => CLS[sz][nearest(SPANS[sz], spanAt(w, sz))]).join(" ");
const withSpan = (w: EnergyWidget, size: Size, n: number): EnergyWidget => (size === "xl" ? { ...w, span: n } : { ...w, spans: { ...w.spans, [size]: n } });

function WidgetBody({ kind, data, org, assets, hasAlerts }: { kind: WidgetKind; data: EnergyOverview; org: string; assets?: string[]; hasAlerts: boolean }) {
  switch (kind) {
    case "kpis":
      return <KpiRow data={data} />;
    case "consumption":
      return <ConsumptionChart data={data} height={300} />;
    case "demand":
      return <DemandChart data={data} height={300} />;
    case "demandToday":
      return <DemandTodayChart data={data} org={org} assets={assets} />;
    case "sectors":
      return <SectorsDonut data={data} />;
    case "quality":
      return <QualityTable rows={data.quality} />;
    case "cost":
      return <CostPanel data={data} org={org} />;
    case "alarms":
      return <AlarmsPanel data={data} org={org} hasAlerts={hasAlerts} />;
  }
}

// One widget: shows once the parts it needs have arrived (each card on its own -- a slow history
// never holds up the live cards); a filtered widget loads its own parts for its assets.
function Widget({ w, base, baseParts, org, hasAlerts }: { w: EnergyWidget; base: EnergyOverview; baseParts: EnergyParts; org: string; hasAlerts: boolean }) {
  const filtered = !!w.assets?.length;
  const own = useEnergyData(org, w.assets ?? [], useTeamSlice(), filtered);
  const data = filtered ? own.data : base;
  const parts = filtered ? own : baseParts;
  return (
    <PartState parts={partsOf(parts, ENERGY_NEEDS[w.widget] ?? ["live"])} height="h-64">
      {data && <WidgetBody kind={w.widget} data={data} org={org} assets={w.assets} hasAlerts={hasAlerts} />}
    </PartState>
  );
}

export function EnergyBoard({ org, data, parts, canAdmin, hasAlerts }: { org: string; data: EnergyOverview; parts: EnergyParts; canAdmin: boolean; hasAlerts: boolean }) {
  const saved = data.settings.layout?.length ? data.settings.layout : DEFAULT_LAYOUT;
  const [draft, setDraft] = useState<EnergyWidget[] | null>(null);
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [overIndex, setOverIndex] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { data: assetOptions = [] } = useQuery({ ...energyAssetsQuery(org, useTeamSlice()), enabled: true });
  const queryClient = useQueryClient();
  const editing = draft !== null;
  const bp = useBreakpoint();
  const [target, setTarget] = useState<Size>(bp === "2xl" ? "2xl" : bp === "xl" ? "xl" : "lg");
  const layout = draft ?? saved;
  const names = new Map(assetOptions.map((a) => [a.id, a.name]));

  const save = useMutation({
    mutationFn: () => saveEnergySettings(org, { layout: draft ?? saved }),
    onMutate: () => setError(null),
    onSuccess: () => {
      setDraft(null);
      void queryClient.invalidateQueries({ queryKey: ["energy", org] });
    },
    onError: (e) => setError(e instanceof Error ? e.message : String(e)),
  });

  const update = (i: number, patch: Partial<EnergyWidget>) => setDraft(layout.map((w, j) => (j === i ? { ...w, ...patch } : w)));
  const move = (from: number, to: number) => {
    if (from === to) return;
    const next = [...layout];
    const [item] = next.splice(from, 1);
    next.splice(to, 0, item!);
    setDraft(next);
  };
  const dragProps = (i: number) =>
    editing
      ? {
          draggable: true,
          onDragStart: (e: DragEvent) => {
            setDragIndex(i);
            e.dataTransfer.effectAllowed = "move";
            e.dataTransfer.setData("text/plain", String(i));
          },
          onDragOver: (e: DragEvent) => {
            e.preventDefault();
            e.dataTransfer.dropEffect = "move";
            if (overIndex !== i) setOverIndex(i);
          },
          onDrop: (e: DragEvent) => {
            e.preventDefault();
            const from = dragIndex ?? Number(e.dataTransfer.getData("text/plain"));
            if (Number.isFinite(from)) move(from, i);
            setDragIndex(null);
            setOverIndex(null);
          },
          onDragEnd: () => {
            setDragIndex(null);
            setOverIndex(null);
          },
        }
      : {};

  return (
    <div className="flex flex-col gap-3">
      {canAdmin && (
        <div className="flex flex-wrap items-center justify-end gap-2">
          {editing ? (
            <>
              <span className="mr-auto text-sm text-muted-foreground">{t("dash.editHelp")}</span>
              <span className="flex items-center gap-1 text-sm" title={t("dash.designForHelp")}>
                {t("dash.designFor")}
                <span className="flex rounded-md border p-0.5">
                  {SIZES.map((sz) => (
                    <button key={sz} type="button" onClick={() => setTarget(sz)} className={`rounded px-2 py-0.5 text-xs ${sz === target ? "bg-primary text-primary-foreground" : "hover:bg-muted"}`}>
                      {sz}
                    </button>
                  ))}
                </span>
              </span>
              <AddWidget onAdd={(kind) => setDraft([...layout, { id: `w-${kind}-${Date.now().toString(36)}`, widget: kind, span: kind === "kpis" ? 12 : 6 }])} />
              <Button size="sm" variant="outline" onClick={() => setDraft(DEFAULT_LAYOUT)}>
                <RotateCcw className="size-4" /> {t("dash.reset")}
              </Button>
              <Button size="sm" variant="outline" onClick={() => setDraft(null)}>
                <X className="size-4" /> {t("common.cancel")}
              </Button>
              <Button size="sm" disabled={save.isPending} onClick={() => save.mutate()}>
                <Save className="size-4" /> {t("dash.saveLayout")}
              </Button>
            </>
          ) : (
            <Button size="sm" variant="outline" onClick={() => setDraft(saved)}>
              <LayoutGrid className="size-4" /> {t("dash.edit")}
            </Button>
          )}
        </div>
      )}
      {error && <p className="text-sm text-destructive">{error}</p>}

      {editing && <p className="text-xs text-muted-foreground">{t("dash.designing", { size: target })}</p>}
      <div className={editing ? "overflow-x-auto" : ""}>
      <div
        className={editing ? "mx-auto grid gap-4" : "grid gap-4 lg:grid-cols-12"}
        style={editing ? { width: DESIGN_WIDTH[target], gridTemplateColumns: "repeat(12, minmax(0, 1fr))" } : undefined}
      >
        {layout.map((w, i) => (
          <div
            key={w.id}
            {...dragProps(i)}
            style={editing ? { gridColumn: `span ${nearest(SPANS[target], spanAt(w, target))} / span ${nearest(SPANS[target], spanAt(w, target))}` } : undefined}
            className={`min-w-0 ${editing ? "" : spanClasses(w)} ${
              editing ? `rounded-2xl border-2 border-dashed p-2 transition-colors ${overIndex === i && dragIndex !== i ? "border-primary bg-primary/5" : "border-muted-foreground/30"} ${dragIndex === i ? "opacity-50" : ""}` : ""
            }`}
          >
            {editing && (
              <WidgetToolbar>
                <GripVertical className="size-4 cursor-grab text-muted-foreground" aria-label={t("dash.drag")} />
                <span className="text-sm font-medium">{t(`dash.widget.${w.widget}`)}</span>
                <select
                  value={nearest(SPANS[target], spanAt(w, target))}
                  onChange={(e) => setDraft(layout.map((x, j) => (j === i ? withSpan(x, target, Number(e.target.value)) : x)))}
                  className="ml-auto rounded border bg-background px-1.5 py-0.5 text-xs"
                  aria-label={t("dash.width")}
                >
                  {SPANS[target].map((s) => (
                    <option key={s} value={s}>{t("dash.columns", { n: s })}</option>
                  ))}
                </select>
                <AssetFilter compact options={assetOptions.map((a) => ({ id: a.id, name: a.name, count: a.meters }))} value={w.assets ?? []} onChange={(ids) => update(i, { assets: ids })} />
                <button type="button" className="rounded p-1 text-muted-foreground hover:bg-destructive/10 hover:text-destructive" aria-label={t("common.remove")} onClick={() => setDraft(layout.filter((_, j) => j !== i))}>
                  <Trash2 className="size-4" />
                </button>
              </WidgetToolbar>
            )}
            {!editing && !!w.assets?.length && (
              <div className="mb-1 truncate px-1 text-xs text-muted-foreground">
                {t("dash.filteredTo", { names: w.assets.map((a) => names.get(a) ?? "…").join(", ") })}
              </div>
            )}
            <div className={editing ? "pointer-events-none select-none" : ""}>
              <Widget w={w} base={data} baseParts={parts} org={org} hasAlerts={hasAlerts} />
            </div>
          </div>
        ))}
        {editing && layout.length === 0 && <p className="col-span-12 text-sm text-muted-foreground">{t("dash.emptyBoard")}</p>}
      </div>
      </div>
    </div>
  );
}

function WidgetToolbar({ children }: { children: ReactNode }) {
  return <div className="mb-2 flex flex-wrap items-center gap-2 rounded-lg bg-muted/60 px-2 py-1.5">{children}</div>;
}

function AddWidget({ onAdd }: { onAdd: (kind: WidgetKind) => void }) {
  return (
    <label className="flex items-center gap-1 rounded-md border bg-background px-2 py-1 text-sm">
      <Plus className="size-4" />
      <select value="" onChange={(e) => e.target.value && onAdd(e.target.value as WidgetKind)} className="bg-transparent" aria-label={t("dash.addWidget")}>
        <option value="">{t("dash.addWidget")}</option>
        {WIDGET_KINDS.map((k) => (
          <option key={k} value={k}>{t(`dash.widget.${k}`)}</option>
        ))}
      </select>
    </label>
  );
}
