import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { FlaskConical, Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ChartGroup, ChartToolbar, GroupChart } from "@/components/charts/ChartGroup";
import { extentOf } from "@/components/charts/traces";
import type { Trace } from "@/components/charts/SignalChart";
import { cn } from "@/lib/utils";
import { fmtDate, fmtDateTime, fmtNumber, t } from "@/i18n";
import { EXPERIMENT_STATUSES, NOTE_KINDS, experimentDataQuery, irrigationCall, type Experiment, type ExperimentData, type NoteKind, type SiteDetail, type Treatment } from "@/lib/irrigation";
import { Field, Panel } from "./Editor";

// Experiments on a site (DECISIONS.md D51), the agronomy counterpart of WebLab's rigs: a period,
// treatments (groups of zones under one regime), and the evidence -- soil moisture per depth per
// treatment, water applied per day, weather, and the field log.

const input = "w-full rounded border bg-background px-2 py-1.5 text-sm";
const PALETTE = ["#0284c7", "#16a34a", "#d97706", "#9333ea", "#dc2626", "#0d9488", "#ca8a04", "#db2777"];
const today = () => new Date().toLocaleDateString("sv-SE");
const DAY = 86_400_000;

export function Experiments({ org, team, detail, selected, onSelect }: { org: string; team?: string; detail: SiteDetail; selected?: string; onSelect: (id: string | undefined) => void }) {
  const [editing, setEditing] = useState<Experiment | "new" | null>(null);
  const exp = detail.experiments.find((x) => x.id === selected);
  if (editing) return <ExperimentForm org={org} team={team} detail={detail} exp={editing === "new" ? null : editing} onDone={(id) => (setEditing(null), id && onSelect(id))} />;
  return (
    <div className="grid gap-4 lg:grid-cols-[16rem_1fr]">
      <aside className="space-y-2">
        {detail.canManage && (
          <Button size="sm" onClick={() => setEditing("new")}>
            <Plus className="size-4" /> {t("irrigation.exp.new")}
          </Button>
        )}
        {detail.experiments.length === 0 && <p className="text-sm text-muted-foreground">{t("irrigation.exp.none")}</p>}
        <ul className="space-y-1">
          {detail.experiments.map((x) => (
            <li key={x.id}>
              <button
                type="button"
                onClick={() => onSelect(x.id)}
                className={cn("w-full rounded-lg border p-2 text-left text-sm transition-colors", x.id === selected ? "border-primary bg-accent/50" : "hover:bg-muted/50")}
              >
                <span className="block font-medium">{x.name}</span>
                <span className="text-xs text-muted-foreground">
                  {t(`irrigation.exp.status.${x.status}`)} · {fmtDate(`${x.startsOn}T12:00:00`)}
                  {x.endsOn ? ` – ${fmtDate(`${x.endsOn}T12:00:00`)}` : ""}
                </span>
              </button>
            </li>
          ))}
        </ul>
      </aside>
      {exp ? (
        <ExperimentView key={exp.id} org={org} team={team} detail={detail} exp={exp} onEdit={() => setEditing(exp)} onDeleted={() => onSelect(undefined)} />
      ) : (
        <div className="flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed p-10 text-center text-sm text-muted-foreground">
          <FlaskConical className="size-8" />
          {t("irrigation.exp.pick")}
        </div>
      )}
    </div>
  );
}

function ExperimentForm({ org, team, detail, exp, onDone }: { org: string; team?: string; detail: SiteDetail; exp: Experiment | null; onDone: (id?: string) => void }) {
  const qc = useQueryClient();
  const zones = detail.site.zones;
  const [f, setF] = useState({
    name: exp?.name ?? "",
    description: exp?.description ?? "",
    status: exp?.status ?? ("planned" as Experiment["status"]),
    startsOn: exp?.startsOn ?? today(),
    endsOn: exp?.endsOn ?? "",
    treatments: exp?.treatments ?? ([] as Treatment[]),
  });
  const [error, setError] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: async () => {
      const body = { ...f, description: f.description || null, endsOn: f.endsOn || null, treatments: f.treatments.filter((x) => x.name.trim()) };
      return exp
        ? irrigationCall<Experiment>(org, team, "PATCH", `/experiments/${exp.id}`, body)
        : irrigationCall<Experiment>(org, team, "POST", `/sites/${detail.site.id}/experiments`, body);
    },
    onMutate: () => setError(null),
    onError: (e) => setError((e as Error).message),
    onSuccess: async (row) => {
      await qc.invalidateQueries({ queryKey: ["irrigation", org] });
      onDone(row.id);
    },
  });
  const used = new Set(f.treatments.flatMap((x) => x.zones));
  const setTr = (i: number, patch: Partial<Treatment>) => setF((x) => ({ ...x, treatments: x.treatments.map((tr, j) => (j === i ? { ...tr, ...patch } : tr)) }));
  return (
    <form
      className="max-w-3xl space-y-4 rounded-xl border bg-card p-4 shadow-xs"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate();
      }}
    >
      <h2 className="font-semibold">{exp ? t("irrigation.exp.edit") : t("irrigation.exp.new")}</h2>
      <Field label={t("irrigation.edit.name")}>
        <input required className={input} value={f.name} maxLength={120} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder={t("irrigation.exp.namePlaceholder")} />
      </Field>
      <Field label={t("irrigation.exp.description")} hint={t("irrigation.exp.descriptionHint")}>
        <textarea className={`${input} min-h-24`} value={f.description} maxLength={5000} onChange={(e) => setF({ ...f, description: e.target.value })} />
      </Field>
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label={t("irrigation.exp.statusLabel")}>
          <select className={input} value={f.status} onChange={(e) => setF({ ...f, status: e.target.value as Experiment["status"] })}>
            {EXPERIMENT_STATUSES.map((s) => (
              <option key={s} value={s}>
                {t(`irrigation.exp.status.${s}`)}
              </option>
            ))}
          </select>
        </Field>
        <Field label={t("irrigation.exp.starts")}>
          <input required type="date" className={input} value={f.startsOn} onChange={(e) => setF({ ...f, startsOn: e.target.value })} />
        </Field>
        <Field label={t("irrigation.exp.ends")} hint={t("irrigation.exp.endsHint")}>
          <input type="date" className={input} value={f.endsOn} min={f.startsOn} onChange={(e) => setF({ ...f, endsOn: e.target.value })} />
        </Field>
      </div>
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-semibold">{t("irrigation.exp.treatments")}</h3>
          <Button type="button" size="xs" variant="outline" onClick={() => setF((x) => ({ ...x, treatments: [...x.treatments, { id: crypto.randomUUID().slice(0, 8), name: "", zones: [] }] }))}>
            <Plus className="size-3.5" /> {t("irrigation.exp.addTreatment")}
          </Button>
        </div>
        <p className="text-xs text-muted-foreground">{zones.length ? t("irrigation.exp.treatmentsHint") : t("irrigation.exp.noZones")}</p>
        {f.treatments.map((tr, i) => (
          <div key={tr.id} className="space-y-2 rounded-lg border p-3">
            <div className="flex gap-2">
              <input className={input} value={tr.name} maxLength={80} placeholder={t("irrigation.exp.treatmentName")} onChange={(e) => setTr(i, { name: e.target.value })} />
              <Button type="button" size="icon" variant="ghost" aria-label={t("common.remove")} onClick={() => setF((x) => ({ ...x, treatments: x.treatments.filter((_, j) => j !== i) }))}>
                <Trash2 className="size-4" />
              </Button>
            </div>
            <input className={input} value={tr.description ?? ""} maxLength={500} placeholder={t("irrigation.exp.treatmentDescription")} onChange={(e) => setTr(i, { description: e.target.value })} />
            <div className="flex flex-wrap gap-1.5">
              {zones.map((z) => {
                const on = tr.zones.includes(z.id);
                return (
                  <button
                    key={z.id}
                    type="button"
                    disabled={!on && used.has(z.id)}
                    onClick={() => setTr(i, { zones: on ? tr.zones.filter((x) => x !== z.id) : [...tr.zones, z.id] })}
                    className={cn("rounded-full border px-2.5 py-0.5 text-xs disabled:opacity-40", on ? "border-transparent text-white" : "hover:bg-muted")}
                    style={on ? { background: z.color ?? "#0284c7" } : undefined}
                  >
                    {z.name}
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </div>
      {error && <p className="text-sm text-destructive">{error}</p>}
      <div className="flex gap-2">
        <Button type="submit" disabled={!f.name.trim() || save.isPending}>
          {exp ? t("common.save") : t("common.create")}
        </Button>
        <Button type="button" variant="outline" onClick={() => onDone()}>
          {t("common.cancel")}
        </Button>
      </div>
    </form>
  );
}

// Groups of series to compare: one per treatment (its zones), or per probe when there are none.
type Group = { key: string; name: string; color: string; zones: Set<string> | null; elementId?: string };

function ExperimentView({ org, team, detail, exp, onEdit, onDeleted }: { org: string; team?: string; detail: SiteDetail; exp: Experiment; onEdit: () => void; onDeleted: () => void }) {
  const qc = useQueryClient();
  const [range, setRange] = useState<{ from?: string; to?: string }>({});
  const q = useQuery(experimentDataQuery(org, team, exp.id, range));
  const del = useMutation({
    mutationFn: () => irrigationCall(org, team, "DELETE", `/experiments/${exp.id}`),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ["irrigation", org] });
      onDeleted();
    },
  });
  const zoneName = (id: string) => detail.site.zones.find((z) => z.id === id)?.name ?? id;
  return (
    <div className="min-w-0 space-y-4">
      <div className="rounded-xl border bg-card p-4 shadow-xs">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <h2 className="text-lg font-semibold">{exp.name}</h2>
            <p className="text-xs text-muted-foreground">
              {t(`irrigation.exp.status.${exp.status}`)} · {fmtDate(`${exp.startsOn}T12:00:00`)}
              {exp.endsOn ? ` – ${fmtDate(`${exp.endsOn}T12:00:00`)}` : ` – ${t("irrigation.exp.ongoing")}`}
            </p>
          </div>
          {detail.canManage && (
            <div className="flex gap-1">
              <Button size="xs" variant="outline" onClick={onEdit}>
                {t("common.edit")}
              </Button>
              <Button size="xs" variant="destructive" disabled={del.isPending} onClick={() => confirm(t("irrigation.exp.deleteConfirm", { name: exp.name })) && del.mutate()}>
                {t("common.delete")}
              </Button>
            </div>
          )}
        </div>
        {exp.description && <p className="mt-2 whitespace-pre-line text-sm">{exp.description}</p>}
        {exp.treatments.length > 0 && (
          <ul className="mt-3 flex flex-wrap gap-2">
            {exp.treatments.map((tr) => (
              <li key={tr.id} className="rounded-lg border px-2.5 py-1.5 text-xs">
                <span className="font-medium">{tr.name}</span>
                {tr.zones.length > 0 && <span className="text-muted-foreground"> · {tr.zones.map(zoneName).join(", ")}</span>}
                {tr.description && <span className="block text-muted-foreground">{tr.description}</span>}
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="flex flex-wrap items-end gap-2 text-sm">
        <Field label={t("irrigation.exp.from")}>
          <input type="date" className={input} value={range.from ?? q.data?.from ?? ""} min={exp.startsOn} onChange={(e) => setRange((r) => ({ ...r, from: e.target.value || undefined }))} />
        </Field>
        <Field label={t("irrigation.exp.to")}>
          <input type="date" className={input} value={range.to ?? q.data?.to ?? ""} onChange={(e) => setRange((r) => ({ ...r, to: e.target.value || undefined }))} />
        </Field>
        <span className="pb-2 text-xs text-muted-foreground">{t("irrigation.exp.rangeHint")}</span>
      </div>

      {q.error && <p className="text-sm text-destructive">{(q.error as Error).message}</p>}
      {q.isPending && <p className="text-sm text-muted-foreground">{t("common.loading")}</p>}
      {q.data && <Evidence detail={detail} exp={exp} data={q.data} />}
      {q.data && <FieldLog org={org} team={team} detail={detail} exp={exp} data={q.data} />}
    </div>
  );
}

const avgSeries = (list: [number, number][][]): [number, number][] => {
  const m = new Map<number, { s: number; n: number }>();
  for (const pts of list)
    for (const [x, y] of pts) {
      const a = m.get(x) ?? { s: 0, n: 0 };
      a.s += y;
      a.n++;
      m.set(x, a);
    }
  return [...m.entries()].sort((a, b) => a[0] - b[0]).map(([x, a]) => [x, a.s / a.n]);
};
const trace = (label: string, color: string, pts: [number, number][], extra: Partial<Trace> = {}): Trace => ({
  label,
  color,
  x: Float64Array.from(pts.map((p) => p[0])),
  y: Float64Array.from(pts.map((p) => p[1])),
  ...extra,
});

function Evidence({ detail, exp, data }: { detail: SiteDetail; exp: Experiment; data: ExperimentData }) {
  const zones = detail.site.zones;
  const groups: Group[] = useMemo(() => {
    if (exp.treatments.length)
      return exp.treatments.map((tr, i) => ({ key: tr.id, name: tr.name, color: zones.find((z) => z.id === tr.zones[0])?.color ?? PALETTE[i % PALETTE.length]!, zones: new Set(tr.zones) }));
    const probes = [...new Map(data.series.filter((s) => s.kind === "soil").map((s) => [s.elementId, s.element])).entries()];
    return probes.map(([id, name], i) => ({ key: id, name, color: PALETTE[i % PALETTE.length]!, zones: null, elementId: id }));
  }, [exp.treatments, zones, data.series]);
  const inGroup = (g: Group, s: ExperimentData["series"][number]) => (g.zones ? !!s.zone && g.zones.has(s.zone) : s.elementId === g.elementId);

  const charts = useMemo(() => {
    const moisture: Trace[] = [];
    const raw: Trace[] = [];
    const temp: Trace[] = [];
    for (const g of groups) {
      const soil = data.series.filter((s) => s.kind === "soil" && inGroup(g, s));
      const depths = [...new Set(soil.filter((s) => s.type === "soil_moisture").map((s) => s.depth))].sort((a, b) => (a ?? 999) - (b ?? 999));
      depths.forEach((d, i) => {
        const pts = avgSeries(soil.filter((s) => s.type === "soil_moisture" && s.depth === d).map((s) => s.points));
        if (pts.length) moisture.push(trace(`${g.name} · ${d === null ? t("irrigation.depthUnknown") : `${d} cm`}`, g.color, pts, { dash: i > 0, width: undefined }));
      });
      for (const s of soil.filter((x) => x.type === "soil_moisture_raw"))
        if (s.points.length) raw.push(trace(`${g.name} · ${s.depth === null ? `#${s.index ?? "?"}` : `${s.depth} cm`}`, g.color, s.points, { dash: (s.index ?? 1) > 1 }));
      const tp = avgSeries(soil.filter((s) => s.type === "soil_temp").map((s) => s.points));
      if (tp.length) temp.push(trace(g.name, g.color, tp));
    }
    // Water per day, per group: the meters of its zones.
    const water: Trace[] = [];
    groups.forEach((g) => {
      const meters = data.water.filter((w) => (g.zones ? !!w.zone && g.zones.has(w.zone) : false));
      const days = new Map<string, number>();
      for (const m of meters) for (const [d, l] of Object.entries(m.days)) days.set(d, (days.get(d) ?? 0) + l);
      const pts = [...days.entries()].sort().map(([d, l]) => [new Date(`${d}T12:00:00`).getTime(), l] as [number, number]);
      if (pts.length) water.push(trace(g.name, g.color, pts, { kind: groups.length === 1 ? "bars" : "step", width: DAY * 0.8 }));
    });
    // Meters in no group (e.g. the main meter): their own trace.
    data.water
      .filter((w) => !groups.some((g) => g.zones && w.zone && g.zones.has(w.zone)))
      .forEach((w, i) => {
        const pts = Object.entries(w.days)
          .sort()
          .map(([d, l]) => [new Date(`${d}T12:00:00`).getTime(), l] as [number, number]);
        if (pts.length) water.push(trace(w.element, PALETTE[(i + 5) % PALETTE.length]!, pts, { kind: "bars", width: DAY * 0.8 }));
      });
    const weather = (type: string) =>
      data.series
        .filter((s) => s.kind === "weather" && s.type === type && s.points.length)
        .map((s, i) => trace(s.element, PALETTE[(i + 2) % PALETTE.length]!, s.points));
    return { moisture, raw, temp, water, airTemp: weather("air_temp"), rain: weather("rain_depth"), solar: weather("solar_rad"), rh: weather("air_rh") };
  }, [groups, data]);

  const all = Object.values(charts).flat();
  const full = all.length ? extentOf(all) : ([new Date(`${data.from}T00:00:00`).getTime(), new Date(`${data.to}T23:59:59`).getTime()] as [number, number]);
  const markers = data.notes.map((n) => new Date(n.at).getTime()).filter((x) => x >= full[0] && x <= full[1]);
  const failed = Object.keys(data.failed).length;
  if (!all.length)
    return (
      <div className="rounded-xl border border-dashed p-6 text-sm text-muted-foreground">
        {t("irrigation.exp.noData")}
        {failed > 0 && <span className="block text-destructive">{t("irrigation.exp.readFailed", { n: failed })}</span>}
      </div>
    );
  const chart = (title: string, traces: Trace[], unit?: string) =>
    traces.length > 0 && (
      <div className="rounded-xl border bg-card p-3 shadow-xs">
        <GroupChart title={title} traces={traces} unit={unit} time showX height={170} markers={markers} />
      </div>
    );
  return (
    <ChartGroup full={full} minSpan={3600_000}>
      <div className="space-y-3">
        <ChartToolbar />
        {failed > 0 && <p className="text-xs text-destructive">{t("irrigation.exp.readFailed", { n: failed })}</p>}
        {chart(t("irrigation.chart.moisture"), charts.moisture, "%")}
        {chart(t("irrigation.chart.raw"), charts.raw)}
        {chart(t("irrigation.chart.water"), charts.water, "L")}
        {chart(t("irrigation.chart.soilTemp"), charts.temp, "°C")}
        {chart(t("irrigation.chart.airTemp"), charts.airTemp, "°C")}
        {chart(t("irrigation.chart.rh"), charts.rh, "%")}
        {chart(t("irrigation.chart.rain"), charts.rain, "mm")}
        {chart(t("irrigation.chart.solar"), charts.solar, "W/m²")}
        {charts.raw.length > 0 && <p className="text-xs text-muted-foreground">{t("irrigation.chart.rawHint")}</p>}
      </div>
    </ChartGroup>
  );
}

function FieldLog({ org, team, detail, exp, data }: { org: string; team?: string; detail: SiteDetail; exp: Experiment; data: ExperimentData }) {
  const qc = useQueryClient();
  const [f, setF] = useState({ kind: "note" as NoteKind, text: "", amount: "", unit: "", at: "", zones: [] as string[] });
  const [error, setError] = useState<string | null>(null);
  const add = useMutation({
    mutationFn: () =>
      irrigationCall(org, team, "POST", `/experiments/${exp.id}/notes`, {
        kind: f.kind,
        text: f.text,
        amount: f.amount.trim() ? Number(f.amount.replace(",", ".")) : null,
        unit: f.unit || null,
        zones: f.zones,
        ...(f.at ? { at: new Date(f.at).toISOString() } : {}),
      }),
    onMutate: () => setError(null),
    onError: (e) => setError((e as Error).message),
    onSuccess: async () => {
      setF({ kind: "note", text: "", amount: "", unit: "", at: "", zones: [] });
      await qc.invalidateQueries({ queryKey: ["irrigation", org, team ?? null, "experiment", exp.id] });
    },
  });
  const del = useMutation({
    mutationFn: (id: string) => irrigationCall(org, team, "DELETE", `/notes/${id}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["irrigation", org, team ?? null, "experiment", exp.id] }),
  });
  const zoneName = (id: string) => detail.site.zones.find((z) => z.id === id)?.name ?? id;
  return (
    <Panel title={t("irrigation.log.title")}>
      {detail.canOperate && (
        <form
          className="grid gap-2 sm:grid-cols-[9rem_1fr]"
          onSubmit={(e) => {
            e.preventDefault();
            add.mutate();
          }}
        >
          <select className={input} value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value as NoteKind })}>
            {NOTE_KINDS.map((k) => (
              <option key={k} value={k}>
                {t(`irrigation.log.kind.${k}`)}
              </option>
            ))}
          </select>
          <input required className={input} value={f.text} maxLength={2000} onChange={(e) => setF({ ...f, text: e.target.value })} placeholder={t("irrigation.log.placeholder")} />
          <div className="flex gap-2 sm:col-span-2">
            <input className={`${input} w-28`} inputMode="decimal" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} placeholder={t("irrigation.log.amount")} />
            <input className={`${input} w-24`} value={f.unit} maxLength={20} onChange={(e) => setF({ ...f, unit: e.target.value })} placeholder="mm, min, kg/ha" />
            <input type="datetime-local" className={`${input} w-52`} value={f.at} onChange={(e) => setF({ ...f, at: e.target.value })} aria-label={t("irrigation.log.when")} />
          </div>
          {detail.site.zones.length > 0 && (
            <div className="flex flex-wrap gap-1.5 sm:col-span-2">
              {detail.site.zones.map((z) => {
                const on = f.zones.includes(z.id);
                return (
                  <button
                    key={z.id}
                    type="button"
                    onClick={() => setF({ ...f, zones: on ? f.zones.filter((x) => x !== z.id) : [...f.zones, z.id] })}
                    className={cn("rounded-full border px-2.5 py-0.5 text-xs", on ? "border-transparent text-white" : "hover:bg-muted")}
                    style={on ? { background: z.color ?? "#0284c7" } : undefined}
                  >
                    {z.name}
                  </button>
                );
              })}
            </div>
          )}
          <div className="sm:col-span-2">
            <Button size="sm" type="submit" disabled={!f.text.trim() || add.isPending}>
              {t("irrigation.log.add")}
            </Button>
            {error && <span className="ml-2 text-sm text-destructive">{error}</span>}
          </div>
        </form>
      )}
      {data.notes.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t("irrigation.log.empty")}</p>
      ) : (
        <ul className="divide-y">
          {data.notes.map((n) => (
            <li key={n.id} className="flex items-start gap-3 py-2 text-sm">
              <span className="w-28 shrink-0 text-xs text-muted-foreground tabular-nums">{fmtDateTime(n.at)}</span>
              <div className="min-w-0 flex-1">
                <span className="mr-2 rounded bg-muted px-1.5 py-0.5 text-xs">{t(`irrigation.log.kind.${n.kind}`)}</span>
                {n.text}
                {n.amount !== null && (
                  <span className="ml-1 font-medium">
                    · {fmtNumber(n.amount)} {n.unit ?? ""}
                  </span>
                )}
                {n.zones.length > 0 && <span className="block text-xs text-muted-foreground">{n.zones.map(zoneName).join(", ")}</span>}
              </div>
              {detail.canManage && (
                <Button size="icon" variant="ghost" aria-label={t("common.delete")} onClick={() => del.mutate(n.id)}>
                  <Trash2 className="size-4" />
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}
