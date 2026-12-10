import { useEffect, useMemo, useRef, useState, type PointerEvent, type ReactNode } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Hand, Pentagon, Spline, Trash2, Undo2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { t } from "@/i18n";
import {
  ASSET_KINDS,
  BACKGROUNDS,
  DEVICE_KINDS,
  KIND_TYPES,
  irrigationCall,
  uuidv7,
  type Background,
  type Element,
  type ElementKind,
  type Pipe,
  type Pt,
  type SiteDetail,
  type Zone,
} from "@/lib/irrigation";
import { SiteLayout } from "./Layout";
import { KIND_COLOR, KIND_ICON, type Hit } from "./glyphs";

// Layout editor (DECISIONS.md D51), for the site's managers. Everything is local until "Save layout"
// (one PUT of the whole layout). Tools: select/move (drag elements and zone corners), place an
// element (palette), draw a pipe (element -> bends -> element), draw a zone (corners, then close).

type Draft = { background: Background; widthM: number; lengthM: number; elements: Element[]; pipes: Pipe[]; zones: Zone[] };
type Tool = { kind: "select" } | { kind: "place"; element: ElementKind } | { kind: "pipe" } | { kind: "zone" };
type Sel = { kind: "element" | "pipe" | "zone"; id: string } | null;
const ZONE_COLORS = ["#0ea5e9", "#22c55e", "#f59e0b", "#a855f7", "#ef4444", "#14b8a6", "#eab308", "#ec4899"];
const input = "w-full rounded border bg-background px-2 py-1.5 text-sm";
const snap = (v: number) => Math.round(v * 2) / 2;

const fromDetail = (d: SiteDetail): Draft => ({
  background: d.site.background,
  widthM: d.site.widthM,
  lengthM: d.site.lengthM,
  elements: d.elements,
  pipes: d.site.pipes,
  zones: d.site.zones,
});

export function LayoutEditor({ org, team, detail, onSaved }: { org: string; team?: string; detail: SiteDetail; onSaved: () => void }) {
  const qc = useQueryClient();
  const [draft, setDraft] = useState<Draft>(() => fromDetail(detail));
  const [dirty, setDirty] = useState(false);
  const [tool, setTool] = useState<Tool>({ kind: "select" });
  const [sel, setSel] = useState<Sel>(null);
  const [path, setPath] = useState<{ kind: "pipe" | "zone"; from?: string; points: Pt[] } | null>(null);
  const drag = useRef<{ kind: "element" | "vertex"; id: string; index?: number; moved: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);

  // A save elsewhere (or a refetch after ours) resets the draft when nothing is pending here.
  const [base, setBase] = useState(detail);
  if (base !== detail && !dirty) {
    setBase(detail);
    setDraft(fromDetail(detail));
  }

  const change = (fn: (d: Draft) => Draft) => {
    setDraft(fn);
    setDirty(true);
  };
  const setTool2 = (x: Tool) => {
    setTool(x);
    setPath(null);
  };

  const save = useMutation({
    mutationFn: () =>
      irrigationCall(org, team, "PUT", `/sites/${detail.site.id}/layout`, {
        ...draft,
        elements: draft.elements.map((e) => ({ id: e.id, kind: e.kind, name: e.name, x: e.x, y: e.y, assetId: e.assetId, deviceId: e.deviceId, config: e.config })),
      }),
    onMutate: () => setError(null),
    onError: (e) => setError((e as Error).message),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ["irrigation", org] });
      setDirty(false);
      onSaved();
    },
  });

  const place = (kind: ElementKind, [x, y]: Pt) => {
    const n = draft.elements.filter((e) => e.kind === kind).length + 1;
    const e: Element = { id: uuidv7(), kind, name: `${t(`irrigation.kind.${kind}`)} ${n}`, x: snap(x), y: snap(y), assetId: null, deviceId: null, config: kind === "sprinkler" ? { radius: 12, arc: 360 } : kind === "hydrometer" ? { litersPerPulse: 1 } : {} };
    change((d) => ({ ...d, elements: [...d.elements, e] }));
    setSel({ kind: "element", id: e.id });
  };

  const onDown = (hit: Hit, ev: PointerEvent) => {
    (ev.currentTarget as unknown as { setPointerCapture?: (id: number) => void }).setPointerCapture?.(ev.pointerId);
    if (tool.kind === "place") {
      if (hit.kind !== "element") place(tool.element, hit.at);
      return;
    }
    if (tool.kind === "pipe") {
      if (hit.kind === "element" && hit.id) {
        if (!path) setPath({ kind: "pipe", from: hit.id, points: [] });
        else if (hit.id !== path.from) {
          const p: Pipe = { id: uuidv7(), from: path.from!, to: hit.id, ...(path.points.length ? { bends: path.points.map(([x, y]) => [snap(x), snap(y)] as Pt) } : {}) };
          change((d) => ({ ...d, pipes: [...d.pipes, p] }));
          setPath(null);
          setSel({ kind: "pipe", id: p.id });
        }
      } else if (path) setPath({ ...path, points: [...path.points, hit.at] });
      return;
    }
    if (tool.kind === "zone") {
      const pts = path?.points ?? [];
      const first = pts[0];
      const span = Math.max(draft.widthM, draft.lengthM) / 40;
      if (first && pts.length >= 3 && Math.hypot(hit.at[0] - first[0], hit.at[1] - first[1]) < span) return closeZone(pts);
      setPath({ kind: "zone", points: [...pts, [snap(hit.at[0]), snap(hit.at[1])]] });
      return;
    }
    // select / move
    if (hit.kind === "element" && hit.id) {
      setSel({ kind: "element", id: hit.id });
      drag.current = { kind: "element", id: hit.id, moved: false };
    } else if (hit.kind === "vertex" && hit.id !== undefined) drag.current = { kind: "vertex", id: hit.id, index: hit.index, moved: false };
    else if ((hit.kind === "pipe" || hit.kind === "zone") && hit.id) setSel({ kind: hit.kind, id: hit.id });
    else setSel(null);
  };
  const onMove = ([x, y]: Pt) => {
    const d = drag.current;
    if (!d) return;
    d.moved = true;
    const nx = Math.min(draft.widthM, Math.max(0, snap(x)));
    const ny = Math.min(draft.lengthM, Math.max(0, snap(y)));
    if (d.kind === "element") change((dr) => ({ ...dr, elements: dr.elements.map((e) => (e.id === d.id ? { ...e, x: nx, y: ny } : e)) }));
    else change((dr) => ({ ...dr, zones: dr.zones.map((z) => (z.id === d.id ? { ...z, polygon: z.polygon.map((p, i) => (i === d.index ? ([nx, ny] as Pt) : p)) } : z)) }));
  };
  const onUp = () => {
    drag.current = null;
  };
  const closeZone = (pts: Pt[]) => {
    const z: Zone = { id: uuidv7(), name: `${t("irrigation.zone")} ${draft.zones.length + 1}`, color: ZONE_COLORS[draft.zones.length % ZONE_COLORS.length], polygon: pts, valve: null, meter: null, targetMin: null, targetMax: null };
    change((d) => ({ ...d, zones: [...d.zones, z] }));
    setPath(null);
    setTool({ kind: "select" });
    setSel({ kind: "zone", id: z.id });
  };

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setPath(null);
        setTool({ kind: "select" });
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);

  const removeElement = (id: string) =>
    change((d) => ({
      ...d,
      elements: d.elements.filter((e) => e.id !== id),
      pipes: d.pipes.filter((p) => p.from !== id && p.to !== id),
      zones: d.zones.map((z) => ({ ...z, valve: z.valve === id ? null : z.valve, meter: z.meter === id ? null : z.meter })),
    }));

  const selected = sel?.kind === "element" ? draft.elements.find((e) => e.id === sel.id) : undefined;
  const selZone = sel?.kind === "zone" ? draft.zones.find((z) => z.id === sel.id) : undefined;
  const selPipe = sel?.kind === "pipe" ? draft.pipes.find((p) => p.id === sel.id) : undefined;
  const hint =
    tool.kind === "place"
      ? t("irrigation.edit.placeHint", { kind: t(`irrigation.kind.${tool.element}`) })
      : tool.kind === "pipe"
        ? path
          ? t("irrigation.edit.pipeNext")
          : t("irrigation.edit.pipeStart")
        : tool.kind === "zone"
          ? t("irrigation.edit.zoneHint")
          : t("irrigation.edit.selectHint");

  return (
    <div className="grid gap-4 xl:grid-cols-[1fr_20rem]">
      <div className="min-w-0 space-y-2">
        <div className="flex flex-wrap items-center gap-1 rounded-lg border bg-card p-1.5">
          <ToolButton active={tool.kind === "select"} onClick={() => setTool2({ kind: "select" })} icon={<Hand className="size-4" />} label={t("irrigation.edit.select")} />
          <ToolButton active={tool.kind === "pipe"} onClick={() => setTool2({ kind: "pipe" })} icon={<Spline className="size-4" />} label={t("irrigation.edit.pipe")} />
          <ToolButton active={tool.kind === "zone"} onClick={() => setTool2({ kind: "zone" })} icon={<Pentagon className="size-4" />} label={t("irrigation.edit.zone")} />
          <span className="mx-1 h-6 w-px bg-border" />
          {[...ASSET_KINDS, ...DEVICE_KINDS].map((k) => {
            const Icon = KIND_ICON[k];
            return (
              <ToolButton
                key={k}
                active={tool.kind === "place" && tool.element === k}
                onClick={() => setTool2({ kind: "place", element: k })}
                icon={<Icon className="size-4" style={{ color: KIND_COLOR[k] }} />}
                label={t(`irrigation.kind.${k}`)}
              />
            );
          })}
          {path?.kind === "zone" && path.points.length >= 3 && (
            <Button size="xs" className="ml-auto" onClick={() => closeZone(path.points)}>
              {t("irrigation.edit.closeZone")}
            </Button>
          )}
        </div>
        <p className="text-xs text-muted-foreground">{hint}</p>
        <div className="overflow-hidden rounded-xl border">
          <SiteLayout
            background={draft.background}
            width={draft.widthM}
            length={draft.lengthM}
            elements={draft.elements}
            pipes={draft.pipes}
            zones={draft.zones}
            selected={sel}
            draft={path}
            onPointerDown={onDown}
            onPointerMove={onMove}
            onPointerUp={onUp}
          />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button disabled={!dirty || save.isPending} onClick={() => save.mutate()}>
            {save.isPending ? t("irrigation.edit.saving") : t("irrigation.edit.save")}
          </Button>
          <Button
            variant="outline"
            disabled={!dirty}
            onClick={() => {
              setDraft(fromDetail(detail));
              setDirty(false);
              setSel(null);
            }}
          >
            <Undo2 className="size-4" /> {t("irrigation.edit.discard")}
          </Button>
          {dirty && <span className="text-xs text-amber-700 dark:text-amber-300">{t("irrigation.edit.unsaved")}</span>}
          {error && <span className="text-sm text-destructive">{error}</span>}
        </div>
      </div>

      <aside className="space-y-3">
        {selected ? (
          <ElementInspector
            key={selected.id}
            e={selected}
            detail={detail}
            onChange={(next) => change((d) => ({ ...d, elements: d.elements.map((x) => (x.id === next.id ? next : x)) }))}
            onDelete={() => {
              removeElement(selected.id);
              setSel(null);
            }}
          />
        ) : selZone ? (
          <ZoneInspector
            key={selZone.id}
            z={selZone}
            elements={draft.elements}
            onChange={(next) => change((d) => ({ ...d, zones: d.zones.map((x) => (x.id === next.id ? next : x)) }))}
            onDelete={() => {
              change((d) => ({ ...d, zones: d.zones.filter((x) => x.id !== selZone.id) }));
              setSel(null);
            }}
          />
        ) : selPipe ? (
          <Panel title={t("irrigation.edit.pipe")}>
            <p className="text-xs text-muted-foreground">
              {draft.elements.find((e) => e.id === selPipe.from)?.name} → {draft.elements.find((e) => e.id === selPipe.to)?.name}
            </p>
            <Field label={t("irrigation.edit.label")}>
              <input className={input} value={selPipe.label ?? ""} maxLength={60} onChange={(e) => change((d) => ({ ...d, pipes: d.pipes.map((p) => (p.id === selPipe.id ? { ...p, label: e.target.value } : p)) }))} placeholder="PEAD 50 mm" />
            </Field>
            <Button
              size="sm"
              variant="destructive"
              onClick={() => {
                change((d) => ({ ...d, pipes: d.pipes.filter((p) => p.id !== selPipe.id) }));
                setSel(null);
              }}
            >
              <Trash2 className="size-4" /> {t("common.delete")}
            </Button>
          </Panel>
        ) : (
          <Panel title={t("irrigation.edit.site")}>
            <Field label={t("irrigation.background")}>
              <select className={input} value={draft.background} onChange={(e) => change((d) => ({ ...d, background: e.target.value as Background }))}>
                {BACKGROUNDS.map((b) => (
                  <option key={b} value={b}>
                    {t(`irrigation.bg.${b}`)}
                  </option>
                ))}
              </select>
            </Field>
            <div className="grid grid-cols-2 gap-2">
              <Field label={t("irrigation.width")}>
                <NumberInput value={draft.widthM} min={1} max={2000} onChange={(v) => change((d) => ({ ...d, widthM: v }))} />
              </Field>
              <Field label={t("irrigation.length")}>
                <NumberInput value={draft.lengthM} min={1} max={2000} onChange={(v) => change((d) => ({ ...d, lengthM: v }))} />
              </Field>
            </div>
            <p className="text-xs text-muted-foreground">{t("irrigation.edit.sizeHint")}</p>
            <p className="text-xs text-muted-foreground">
              {t("irrigation.edit.counts", { elements: draft.elements.length, pipes: draft.pipes.length, zones: draft.zones.length })}
            </p>
          </Panel>
        )}
      </aside>
    </div>
  );
}

function ToolButton({ active, onClick, icon, label }: { active: boolean; onClick: () => void; icon: ReactNode; label: string }) {
  return (
    <button type="button" onClick={onClick} title={label} className={cn("flex items-center gap-1 rounded-md px-2 py-1 text-xs transition-colors", active ? "bg-primary text-primary-foreground" : "hover:bg-muted")}>
      {icon}
      <span className="hidden 2xl:inline">{label}</span>
    </button>
  );
}

export function Panel({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="space-y-3 rounded-xl border bg-card p-4 shadow-xs">
      <h3 className="font-semibold">{title}</h3>
      {children}
    </div>
  );
}
export function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="flex flex-col gap-1 text-sm">
      <span className="text-xs font-medium text-muted-foreground">{label}</span>
      {children}
      {hint && <span className="text-xs text-muted-foreground">{hint}</span>}
    </label>
  );
}
function NumberInput({ value, onChange, min, max, step = 0.5, placeholder }: { value: number | null | undefined; onChange: (v: number) => void; min?: number; max?: number; step?: number; placeholder?: string }) {
  const [text, setText] = useState(value == null ? "" : String(value));
  const [prev, setPrev] = useState(value);
  if (prev !== value) {
    setPrev(value);
    setText(value == null ? "" : String(value));
  }
  return (
    <input
      className={input}
      inputMode="decimal"
      value={text}
      placeholder={placeholder}
      onChange={(e) => setText(e.target.value)}
      onBlur={() => {
        const v = Number(text.replace(",", "."));
        if (text.trim() !== "" && Number.isFinite(v)) onChange(Math.min(max ?? Infinity, Math.max(min ?? -Infinity, v)));
        else setText(value == null ? "" : String(value));
      }}
      step={step}
    />
  );
}
function OptionalNumber({ value, onChange, min, max, placeholder }: { value: number | null | undefined; onChange: (v: number | null) => void; min?: number; max?: number; placeholder?: string }) {
  const [text, setText] = useState(value == null ? "" : String(value));
  const [prev, setPrev] = useState(value);
  if (prev !== value) {
    setPrev(value);
    setText(value == null ? "" : String(value));
  }
  return (
    <input
      className={input}
      inputMode="decimal"
      value={text}
      placeholder={placeholder}
      onChange={(e) => setText(e.target.value)}
      onBlur={() => {
        if (text.trim() === "") return onChange(null);
        const v = Number(text.replace(",", "."));
        if (Number.isFinite(v)) onChange(Math.min(max ?? Infinity, Math.max(min ?? -Infinity, v)));
        else setText(value == null ? "" : String(value));
      }}
    />
  );
}

function ElementInspector({ e, detail, onChange, onDelete }: { e: Element; detail: SiteDetail; onChange: (e: Element) => void; onDelete: () => void }) {
  const types = KIND_TYPES[e.kind];
  const candidates = useMemo(() => detail.devices.filter((d) => d.sensors.some((s) => types.includes(s.type))), [detail.devices, types]);
  const device = detail.devices.find((d) => d.id === e.deviceId);
  const cfg = e.config;
  const set = (patch: Partial<Element["config"]>) => onChange({ ...e, config: { ...cfg, ...patch } });
  const moisture = device?.sensors.filter((s) => s.type === "soil_moisture" || s.type === "soil_moisture_raw") ?? [];
  const channels = [...new Set(device?.sensors.filter((s) => s.type === "solenoid_valve_status" && s.index !== null).map((s) => s.index!) ?? [])];
  const isAsset = (ASSET_KINDS as readonly string[]).includes(e.kind);
  return (
    <Panel title={t(`irrigation.kind.${e.kind}`)}>
      <Field label={t("irrigation.edit.name")}>
        <input className={input} value={e.name} maxLength={80} onChange={(ev) => onChange({ ...e, name: ev.target.value })} />
      </Field>
      <p className="text-xs text-muted-foreground">{isAsset ? (e.assetId ? t("irrigation.edit.assetLinked") : t("irrigation.edit.assetNew")) : t("irrigation.edit.deviceKind")}</p>
      {(types.length > 0 || e.kind === "valve") && (
        <Field label={e.kind === "valve" ? t("irrigation.edit.controller") : t("irrigation.edit.device")} hint={candidates.length ? undefined : t("irrigation.edit.noDevices", { types: types.join(", ") })}>
          <select className={input} value={e.deviceId ?? ""} onChange={(ev) => onChange({ ...e, deviceId: ev.target.value || null, config: { ...cfg, depths: {}, calibration: {}, channel: undefined } })}>
            <option value="">{t("irrigation.edit.noDevice")}</option>
            {candidates.map((d) => (
              <option key={d.id} value={d.id}>
                {d.label}
              </option>
            ))}
          </select>
        </Field>
      )}
      {e.kind === "valve" && device && channels.length > 0 && (
        <Field label={t("irrigation.edit.channel")}>
          <select className={input} value={cfg.channel ?? ""} onChange={(ev) => set({ channel: ev.target.value ? Number(ev.target.value) : undefined })}>
            <option value="">—</option>
            {channels.map((c) => (
              <option key={c} value={c}>
                {device.sensors.find((s) => s.type === "solenoid_valve_status" && s.index === c)?.name ?? `#${c}`}
              </option>
            ))}
          </select>
        </Field>
      )}
      {e.kind === "sprinkler" && (
        <div className="grid grid-cols-2 gap-2">
          <Field label={t("irrigation.edit.radius")}>
            <NumberInput value={cfg.radius ?? 0} min={0} max={100} onChange={(v) => set({ radius: v })} />
          </Field>
          <Field label={t("irrigation.edit.arc")}>
            <NumberInput value={cfg.arc ?? 360} min={0} max={360} step={15} onChange={(v) => set({ arc: v })} />
          </Field>
        </div>
      )}
      {e.kind === "hydrometer" && (
        <Field label={t("irrigation.edit.litersPerPulse")} hint={t("irrigation.edit.litersPerPulseHint")}>
          <NumberInput value={cfg.litersPerPulse ?? 1} min={0.001} max={10000} step={0.1} onChange={(v) => set({ litersPerPulse: v })} />
        </Field>
      )}
      {e.kind === "soil" && moisture.length > 0 && (
        <div className="space-y-2">
          <p className="text-xs font-medium text-muted-foreground">{t("irrigation.edit.depths")}</p>
          {moisture.map((s) => (
            <div key={s.id} className="space-y-1 rounded border p-2">
              <p className="text-xs">
                {s.name ?? s.type}
                {s.index !== null && <span className="text-muted-foreground"> · #{s.index}</span>}
              </p>
              <Field label={t("irrigation.edit.depthCm")}>
                <OptionalNumber value={cfg.depths?.[s.id]} min={0} max={500} placeholder={t("irrigation.edit.depthUnset")} onChange={(v) => {
                  const depths = { ...(cfg.depths ?? {}) };
                  if (v === null) delete depths[s.id];
                  else depths[s.id] = v;
                  set({ depths });
                }} />
              </Field>
              {s.type === "soil_moisture_raw" && (
                <div className="grid grid-cols-2 gap-2">
                  <Field label="a">
                    <OptionalNumber value={cfg.calibration?.[s.id]?.a} onChange={(a) => {
                      const cal = { ...(cfg.calibration ?? {}) };
                      if (a === null) delete cal[s.id];
                      else cal[s.id] = { a, b: cal[s.id]?.b ?? 0 };
                      set({ calibration: cal });
                    }} />
                  </Field>
                  <Field label="b">
                    <OptionalNumber value={cfg.calibration?.[s.id]?.b} onChange={(b) => {
                      const cal = { ...(cfg.calibration ?? {}) };
                      cal[s.id] = { a: cal[s.id]?.a ?? 1, b: b ?? 0 };
                      set({ calibration: cal });
                    }} />
                  </Field>
                  <p className="col-span-2 text-xs text-muted-foreground">{t("irrigation.edit.calibrationHint")}</p>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
      <p className="text-xs text-muted-foreground tabular-nums">
        x {e.x} m · y {e.y} m
      </p>
      <Button size="sm" variant="destructive" onClick={onDelete}>
        <Trash2 className="size-4" /> {t("common.delete")}
      </Button>
    </Panel>
  );
}

function ZoneInspector({ z, elements, onChange, onDelete }: { z: Zone; elements: Element[]; onChange: (z: Zone) => void; onDelete: () => void }) {
  const valves = elements.filter((e) => e.kind === "valve");
  const meters = elements.filter((e) => e.kind === "hydrometer");
  return (
    <Panel title={t("irrigation.zone")}>
      <Field label={t("irrigation.edit.name")}>
        <input className={input} value={z.name} maxLength={80} onChange={(e) => onChange({ ...z, name: e.target.value })} />
      </Field>
      <div className="flex flex-wrap gap-1.5">
        {ZONE_COLORS.map((c) => (
          <button key={c} type="button" aria-label={c} onClick={() => onChange({ ...z, color: c })} className={cn("size-6 rounded-full border-2", z.color === c ? "border-foreground" : "border-transparent")} style={{ background: c }} />
        ))}
      </div>
      <Field label={t("irrigation.kind.valve")}>
        <select className={input} value={z.valve ?? ""} onChange={(e) => onChange({ ...z, valve: e.target.value || null })}>
          <option value="">—</option>
          {valves.map((v) => (
            <option key={v.id} value={v.id}>
              {v.name}
            </option>
          ))}
        </select>
      </Field>
      <Field label={t("irrigation.kind.hydrometer")} hint={t("irrigation.edit.zoneMeterHint")}>
        <select className={input} value={z.meter ?? ""} onChange={(e) => onChange({ ...z, meter: e.target.value || null })}>
          <option value="">—</option>
          {meters.map((v) => (
            <option key={v.id} value={v.id}>
              {v.name}
            </option>
          ))}
        </select>
      </Field>
      <div className="grid grid-cols-2 gap-2">
        <Field label={t("irrigation.edit.targetMin")}>
          <OptionalNumber value={z.targetMin} min={0} max={100} onChange={(v) => onChange({ ...z, targetMin: v })} placeholder="%" />
        </Field>
        <Field label={t("irrigation.edit.targetMax")}>
          <OptionalNumber value={z.targetMax} min={0} max={100} onChange={(v) => onChange({ ...z, targetMax: v })} placeholder="%" />
        </Field>
      </div>
      <p className="text-xs text-muted-foreground">{t("irrigation.edit.targetHint")}</p>
      <Button size="sm" variant="destructive" onClick={onDelete}>
        <Trash2 className="size-4" /> {t("common.delete")}
      </Button>
    </Panel>
  );
}
