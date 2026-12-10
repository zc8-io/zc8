import { useRef, useState, type PointerEvent as RPointerEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { Minus, Plus, Scan } from "lucide-react";
import { band, type BuildingMetric } from "@zc8/types";
import { deviceOnline, deviceValue, fmtMetric, planImageQuery, spaceValue, type BDevice, type Live, type PlanInfo, type Rect, type Place } from "@/lib/buildings";
import { t } from "@/i18n";

// A building's or floor's 2D drawing with its rooms (rectangles, coloured by the chosen metric) and
// its devices (dots). Positions are normalised (0..1) so a re-uploaded plan at another resolution
// keeps them. View: wheel/buttons zoom, drag pans, click a room or device. Edit: drag rooms
// (corner = resize) and devices; draw the rectangle of the room picked in `drawing`.
export type Layout = {
  rooms: Record<string, Rect | null>;
  devices: Record<string, { x: number; y: number } | null>;
};

const TONE = ["fill-emerald-500/35 stroke-emerald-600", "fill-amber-400/40 stroke-amber-600", "fill-red-500/40 stroke-red-600"] as const;
const clamp = (v: number, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, v));

export function FloorPlan(props: {
  plan: PlanInfo;
  rooms: Place[];
  devices: BDevice[]; // devices to show (placed on this plan, or placeable while editing)
  places: Place[];
  allDevices: BDevice[];
  live: Live | undefined;
  metric: BuildingMetric;
  selected?: string | null;
  onSelect?: (id: string, kind: "room" | "device") => void;
  editing?: boolean;
  layout?: Layout; // pending edits (editing)
  onLayout?: (l: Layout) => void;
  drawing?: string | null; // room id whose rectangle the next drag draws
  placing?: string | null; // device id the next click drops
  onDone?: () => void; // drawing/placing finished
}) {
  const { plan, rooms, devices, places, allDevices, live, metric, editing, layout, onLayout } = props;
  const img = useQuery(planImageQuery(plan.url));
  const svgRef = useRef<SVGSVGElement>(null);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const drag = useRef<
    | null
    | { kind: "pan"; sx: number; sy: number; px: number; py: number }
    | {
        kind: "room";
        id: string;
        mode: "move" | "resize" | "draw";
        start: { x: number; y: number };
        orig: Rect;
      }
    | { kind: "device"; id: string }
  >(null);
  const [draft, setDraft] = useState<Layout | null>(null); // live while dragging
  const W = plan.width,
    H = plan.height;

  const cur: Layout = draft ?? layout ?? { rooms: {}, devices: {} };
  const shapeOf = (r: Place) => (r.id in cur.rooms ? cur.rooms[r.id] : r.shape);
  const posOf = (d: BDevice) => (d.id in cur.devices ? cur.devices[d.id] : d.placement?.planId === plan.assetId ? { x: d.placement.x, y: d.placement.y } : null);

  const toNorm = (e: { clientX: number; clientY: number }) => {
    const r = svgRef.current!.getBoundingClientRect();
    return {
      x: clamp((e.clientX - r.left) / r.width),
      y: clamp((e.clientY - r.top) / r.height),
    };
  };

  function down(e: RPointerEvent, target?: { kind: "room"; id: string; mode: "move" | "resize" } | { kind: "device"; id: string }) {
    if (e.button !== 0) return;
    const p = toNorm(e);
    if (editing && props.placing) {
      onLayout?.({ ...cur, devices: { ...cur.devices, [props.placing]: p } });
      props.onDone?.();
      return;
    }
    if (editing && props.drawing) {
      drag.current = {
        kind: "room",
        id: props.drawing,
        mode: "draw",
        start: p,
        orig: { x: p.x, y: p.y, w: 0, h: 0 },
      };
    } else if (editing && target?.kind === "room") {
      const r = rooms.find((x) => x.id === target.id);
      const s = r && shapeOf(r);
      if (!s) return;
      drag.current = {
        kind: "room",
        id: target.id,
        mode: target.mode,
        start: p,
        orig: s,
      };
    } else if (editing && target?.kind === "device") {
      drag.current = { kind: "device", id: target.id };
    } else {
      if (target) props.onSelect?.(target.id, target.kind);
      drag.current = {
        kind: "pan",
        sx: e.clientX,
        sy: e.clientY,
        px: pan.x,
        py: pan.y,
      };
    }
    e.stopPropagation();
    (e.currentTarget as Element).setPointerCapture?.(e.pointerId);
  }

  function move(e: RPointerEvent) {
    const d = drag.current;
    if (!d) return;
    if (d.kind === "pan") {
      setPan({ x: d.px + (e.clientX - d.sx), y: d.py + (e.clientY - d.sy) });
      return;
    }
    const p = toNorm(e);
    if (d.kind === "device") {
      setDraft({ ...cur, devices: { ...cur.devices, [d.id]: p } });
      return;
    }
    const o = d.orig;
    let r: Rect;
    if (d.mode === "draw")
      r = {
        x: Math.min(d.start.x, p.x),
        y: Math.min(d.start.y, p.y),
        w: Math.abs(p.x - d.start.x),
        h: Math.abs(p.y - d.start.y),
      };
    else if (d.mode === "move")
      r = {
        ...o,
        x: clamp(o.x + p.x - d.start.x, 0, 1 - o.w),
        y: clamp(o.y + p.y - d.start.y, 0, 1 - o.h),
      };
    else
      r = {
        ...o,
        w: clamp(p.x - o.x, 0.005, 1 - o.x),
        h: clamp(p.y - o.y, 0.005, 1 - o.y),
      };
    setDraft({ ...cur, rooms: { ...cur.rooms, [d.id]: r } });
  }

  function up() {
    const d = drag.current;
    drag.current = null;
    if (!d || d.kind === "pan") return;
    if (draft) {
      const r = draft.rooms[(d as { id: string }).id];
      // A click without a drag while drawing makes no room.
      if (d.kind === "room" && d.mode === "draw" && r && (r.w < 0.005 || r.h < 0.005)) setDraft(null);
      else onLayout?.(draft);
    }
    setDraft(null);
    if (d.kind === "room" && d.mode === "draw") props.onDone?.();
  }

  const shown = rooms.filter((r) => shapeOf(r));
  const placed = devices.filter((d) => posOf(d));
  const neutralMax = Math.max(1, ...shown.map((r) => spaceValue(r.id, metric, places, allDevices, live) ?? 0));

  return (
    <div className="relative overflow-hidden rounded-xl border bg-muted/30" style={{ touchAction: "none" }}>
      <div className="absolute top-2 right-2 z-10 flex flex-col gap-1">
        {[
          {
            icon: Plus,
            label: t("buildings.zoomIn"),
            fn: () => setZoom((z) => Math.min(8, z * 1.25)),
          },
          {
            icon: Minus,
            label: t("buildings.zoomOut"),
            fn: () => setZoom((z) => Math.max(0.5, z / 1.25)),
          },
          {
            icon: Scan,
            label: t("buildings.fit"),
            fn: () => (setZoom(1), setPan({ x: 0, y: 0 })),
          },
        ].map(({ icon: I, label, fn }) => (
          <button key={label} type="button" onClick={fn} title={label} aria-label={label} className="flex size-8 items-center justify-center rounded-md border bg-card shadow-xs hover:bg-muted">
            <I className="size-4" />
          </button>
        ))}
      </div>
      <div
        className={editing && (props.drawing || props.placing) ? "cursor-crosshair" : "cursor-grab active:cursor-grabbing"}
        onWheel={(e) => {
          if (!e.ctrlKey && !e.metaKey) return;
          e.preventDefault();
          setZoom((z) => clamp(z * (e.deltaY < 0 ? 1.1 : 1 / 1.1), 0.5, 8));
        }}
      >
        <div
          style={{
            transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
            transformOrigin: "center",
            transition: "transform 120ms",
          }}
        >
          <div className="relative w-full" style={{ aspectRatio: `${W} / ${H}` }}>
            {img.data ? (
              <img src={img.data} alt="" draggable={false} className="absolute inset-0 size-full select-none object-contain dark:opacity-85 dark:invert" />
            ) : (
              <div className="absolute inset-0 animate-pulse bg-muted" />
            )}
            <svg
              ref={svgRef}
              viewBox={`0 0 ${W} ${H}`}
              preserveAspectRatio="none"
              className="absolute inset-0 size-full"
              onPointerDown={(e) => down(e)}
              onPointerMove={move}
              onPointerUp={up}
              onPointerCancel={up}
            >
              {shown.map((r) => {
                const s = shapeOf(r)!;
                const v = spaceValue(r.id, metric, places, allDevices, live);
                const b = v === undefined ? null : band(metric, v);
                const cls =
                  v === undefined
                    ? "fill-muted-foreground/10 stroke-muted-foreground/50"
                    : metric.agg === "any"
                      ? v > 0
                        ? "fill-sky-500/40 stroke-sky-600"
                        : "fill-muted-foreground/15 stroke-muted-foreground/60"
                      : b === null
                        ? "fill-sky-500 stroke-sky-600"
                        : TONE[b];
                const opacity = v !== undefined && metric.agg !== "any" && b === null ? 0.15 + 0.45 * (v / neutralMax) : undefined;
                const sel = props.selected === r.id;
                return (
                  <g key={r.id}>
                    <rect
                      x={s.x * W}
                      y={s.y * H}
                      width={s.w * W}
                      height={s.h * H}
                      className={`${cls} ${editing ? "cursor-move" : "cursor-pointer"}`}
                      fillOpacity={opacity}
                      strokeWidth={sel ? 6 : 2.5}
                      vectorEffect="non-scaling-stroke"
                      onPointerDown={(e) => down(e, { kind: "room", id: r.id, mode: "move" })}
                    >
                      <title>{`${r.name}: ${fmtMetric(metric, v, t("buildings.occupied"), t("buildings.vacant"))}`}</title>
                    </rect>
                    <foreignObject x={s.x * W} y={s.y * H} width={s.w * W} height={s.h * H} className="pointer-events-none overflow-visible">
                      <div className="flex size-full flex-col items-center justify-center p-1 text-center leading-tight" style={{ fontSize: Math.max(W, H) / 60 }}>
                        <span className="max-w-full truncate font-medium text-foreground/80">{r.name}</span>
                        <span className="font-bold tabular-nums text-foreground" style={{ fontSize: "1.6em" }}>
                          {fmtMetric(metric, v, t("buildings.occupied"), t("buildings.vacant"))}
                        </span>
                      </div>
                    </foreignObject>
                    {editing && r.canEdit && (
                      <rect
                        x={(s.x + s.w) * W - 14}
                        y={(s.y + s.h) * H - 14}
                        width={18}
                        height={18}
                        className="cursor-nwse-resize fill-primary"
                        onPointerDown={(e) => down(e, { kind: "room", id: r.id, mode: "resize" })}
                      />
                    )}
                  </g>
                );
              })}
              {placed.map((d) => {
                const p = posOf(d)!;
                const v = deviceValue(d, metric, live);
                const online = deviceOnline(live, d.id);
                const sel = props.selected === d.id;
                const R = Math.max(10, Math.min(W, H) / 70);
                return (
                  <g key={d.id} className={editing ? "cursor-move" : "cursor-pointer"} onPointerDown={(e) => down(e, { kind: "device", id: d.id })}>
                    <circle cx={p.x * W} cy={p.y * H} r={R * (sel ? 1.5 : 1)} className={online ? "fill-primary stroke-background" : "fill-muted-foreground stroke-background"} strokeWidth={R / 3} />
                    <title>{`${d.model} ${d.label}${v !== undefined ? ` · ${fmtMetric(metric, v, t("buildings.occupied"), t("buildings.vacant"))}` : ""}`}</title>
                  </g>
                );
              })}
            </svg>
          </div>
        </div>
      </div>
    </div>
  );
}
