import { useCallback, useEffect, useRef, useState } from "react";
import { fmtDate, fmtNumber, fmtTime, t } from "@/i18n";
import { cn } from "@/lib/utils";
import { keyOf, useShownTraces } from "./series-filter";
import { clampView, timeTicks, type View } from "./view";

// The analysis chart of every app (DECISIONS.md D26 for Race, D47 everywhere else): a fast canvas
// chart whose x window and cursor are owned by the caller -- usually a ChartGroup, so every chart
// of a page zooms, pans and hovers together, i2/Catapult style.
//   wheel / trackpad pinch   zoom around the pointer        drag            pan
//   shift + drag             zoom to the selected span        double-click    show everything
//   two-finger pinch/drag    zoom/pan on touch screens        ← → + − 0       keyboard (when focused)
// With two or more series, each series is a chip above the chart: click to show only it, click
// more to compare several, click again to drop one (none picked = all). Inside a ChartGroup the
// group's filter (Trace.key, e.g. a sensor_type picked for the whole page) applies until the chart's
// own chips are used.
// Large series are drawn as min/max per pixel column, so 100k+ samples stay smooth.

export type TraceKind = "line" | "area" | "bars" | "step";
export type Trace = {
  label: string;
  key?: string; // what chip filters match (default: label), e.g. the sensor_type
  unit?: string; // shown with the value at the cursor when the chart mixes units
  scale?: string; // series with different scales (units) are each fitted to the height, see `normalize`
  color: string; // any CSS color, or var(--token)
  x: Float64Array;
  y: Float64Array;
  kind?: TraceKind;
  dash?: boolean;
  width?: number; // bars: width in x units (e.g. a day)
  lo?: Float64Array; // optional min/max band drawn behind the trace (bucketed series)
  hi?: Float64Array;
};
export type RefLine = { y: number; color: string; label?: string };

type Props = {
  title?: string;
  unit?: string;
  traces: Trace[];
  view: View;
  full: View;
  onView: (v: View) => void;
  cursor: number | null;
  onCursor: (x: number | null) => void;
  // Time axis (x in epoch ms): ticks on round local times, labels by zoom level.
  time?: boolean;
  xFormat?: (x: number) => string;
  cursorFormat?: (x: number) => string;
  yFormat?: (y: number) => string;
  height?: number;
  showX?: boolean;
  markers?: number[];
  zeroLine?: boolean;
  refLines?: RefLine[];
  minSpan?: number; // narrowest zoom, in x units
  legend?: boolean; // series chips (default: when there are 2+ series)
  chipsCompact?: boolean; // chips on one scrolling line (small charts with many series)
  chipDragData?: (key: string) => string | undefined; // makes chips draggable (MIME_SERIES)
  // Series of different scales (Trace.scale) on one chart: each is fitted to the chart's height
  // (y axis in % of its own visible range); values at the cursor stay real, with their units.
  normalize?: boolean;
};

// Drag payload of a series chip (ChartsBoard: drop it on another chart).
export const MIME_SERIES = "application/x-zc8-series";

export function SeriesChips({
  traces,
  selection,
  onToggle,
  className,
  compact = false,
  dragData,
}: {
  traces: Trace[];
  selection: string[];
  onToggle: (key: string) => void;
  className?: string;
  compact?: boolean;
  dragData?: (key: string) => string | undefined;
}) {
  const seen = new Set<string>();
  const chips = traces.filter((tr) => !seen.has(keyOf(tr)) && seen.add(keyOf(tr)));
  return (
    <div className={cn("flex gap-1 px-1 pb-1", compact ? "overflow-x-auto [scrollbar-width:thin]" : "flex-wrap", className)} role="group" aria-label={t("chart.series")}>
      {chips.map((tr) => {
        const k = keyOf(tr);
        const on = selection.includes(k);
        const data = dragData?.(k);
        // A span, not a <button>: Firefox never starts a drag from a button.
        return (
          <span
            key={k}
            role="button"
            tabIndex={0}
            aria-pressed={on}
            draggable={!!data}
            onDragStart={(e) => {
              if (!data) return;
              e.dataTransfer.effectAllowed = "copyMove";
              e.dataTransfer.setData(MIME_SERIES, data);
              e.dataTransfer.setData("text/plain", k);
            }}
            onClick={() => onToggle(k)}
            onKeyDown={(e) => {
              if (e.key !== "Enter" && e.key !== " ") return;
              e.preventDefault();
              onToggle(k);
            }}
            title={on ? t("chart.chipOff") : data ? t("chart.chipOnDrag") : t("chart.chipOn")}
            className={cn(
              "inline-flex shrink-0 cursor-pointer select-none items-center gap-1.5 whitespace-nowrap rounded-full border px-2 py-0.5 text-[11px] leading-4 transition-colors",
              on ? "border-foreground/40 bg-muted font-medium text-foreground" : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
              selection.length > 0 && !on && "opacity-50",
            )}
          >
            <span className="inline-block h-[3px] w-3 rounded" style={{ background: tr.dash ? `repeating-linear-gradient(90deg, ${tr.color} 0 3px, transparent 3px 5px)` : tr.color }} />
            {k}
          </span>
        );
      })}
    </div>
  );
}

const PAD = { l: 54, r: 10, t: 20 };
const DAY = 86_400_000;

function lowerIdx(x: Float64Array, v: number) {
  let lo = 0;
  let hi = x.length - 1;
  if (!x.length || v <= x[0]!) return 0;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (x[mid]! <= v) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

// The trace's value at x: interpolated for lines/areas, the bar under x, the step in force.
function valueAt(tr: Trace, v: number): number | null {
  if (!tr.x.length) return null;
  const kind = tr.kind ?? "line";
  if (kind === "bars") {
    const w = (tr.width ?? 0) / 2;
    const i = lowerIdx(tr.x, v + w);
    for (const j of [i, i + 1, i - 1]) if (j >= 0 && j < tr.x.length && Math.abs(tr.x[j]! - v) <= w) return Number.isFinite(tr.y[j]!) ? tr.y[j]! : null;
    return null;
  }
  if (v < tr.x[0]! || v > tr.x[tr.x.length - 1]!) return null;
  const i = lowerIdx(tr.x, v);
  if (kind === "step" || i >= tr.x.length - 1) return Number.isFinite(tr.y[i]!) ? tr.y[i]! : null;
  const f = tr.x[i + 1]! === tr.x[i]! ? 0 : (v - tr.x[i]!) / (tr.x[i + 1]! - tr.x[i]!);
  const y = tr.y[i]! + f * (tr.y[i + 1]! - tr.y[i]!);
  return Number.isFinite(y) ? y : null;
}

function niceTicks(a: number, b: number, n: number) {
  const span = b - a || 1;
  const raw = span / n;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => span / s <= n) ?? 10 * mag;
  const out: number[] = [];
  for (let v = Math.ceil(a / step) * step; v <= b + 1e-9; v += step) out.push(Number(v.toPrecision(12)));
  return out;
}

const fmtY = (v: number) => (Math.abs(v) >= 10_000 ? fmtNumber(v, { notation: "compact" }) : Math.abs(v) >= 1000 ? v.toFixed(0) : Math.abs(v) >= 10 ? v.toFixed(1) : v.toFixed(2));
const timeLabel = (x: number, step: number) => (step >= DAY ? fmtDate(x, { day: "2-digit", month: "2-digit" }) : fmtTime(x, { hour: "2-digit", minute: "2-digit" }));
const timeCursor = (x: number) => `${fmtDate(x, { day: "2-digit", month: "2-digit" })} ${fmtTime(x, { hour: "2-digit", minute: "2-digit" })}`;

// Canvas can't read var(--token): resolve it once per draw, from the canvas itself -- a container
// can restyle its charts by redefining --foreground / --muted-foreground / --border / --chart-n.
function resolver(el: Element) {
  const css = getComputedStyle(el);
  return (c: string) => {
    const m = /^var\((--[^),]+)/.exec(c.trim());
    return m ? css.getPropertyValue(m[1]!).trim() || "#888" : c;
  };
}

export function SignalChart({
  title,
  unit,
  traces,
  view,
  full,
  onView,
  cursor,
  onCursor,
  time = false,
  xFormat,
  cursorFormat,
  yFormat = fmtY,
  height = 150,
  showX = false,
  markers = [],
  zeroLine = false,
  refLines = [],
  minSpan,
  legend,
  chipsCompact,
  chipDragData,
  normalize = false,
}: Props) {
  const { shown, keys, selection, toggle } = useShownTraces(traces);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [width, setWidth] = useState(600);
  const [select, setSelect] = useState<{ a: number; b: number } | null>(null);
  const drag = useRef<{ mode: "pan" | "select"; startPx: number; startView: View } | null>(null);
  const pointers = useRef(new Map<number, number>());
  const pinch = useRef<{ dist: number; view: View; mid: number } | null>(null);
  const H = height + (showX ? 18 : 6);
  const plotW = Math.max(10, width - PAD.l - PAD.r);
  const plotH = height - PAD.t;
  const clamp = useCallback((v: View) => clampView(v, full, minSpan), [full, minSpan]);

  const pxToX = useCallback((px: number) => view[0] + ((px - PAD.l) / plotW) * (view[1] - view[0]), [view, plotW]);
  const xToPx = useCallback((x: number) => PAD.l + ((x - view[0]) / (view[1] - view[0] || 1)) * plotW, [view, plotW]);

  useEffect(() => {
    const el = canvas.current?.parentElement;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setWidth(Math.max(200, Math.floor(e!.contentRect.width))));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Drawing.
  useEffect(() => {
    const c = canvas.current;
    if (!c) return;
    const dpr = window.devicePixelRatio || 1;
    c.width = width * dpr;
    c.height = H * dpr;
    const g = c.getContext("2d")!;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, width, H);
    const color = resolver(c);
    const fg = color("var(--foreground)");
    const muted = color("var(--muted-foreground)");
    const grid = color("var(--border)");
    g.font = "11px ui-sans-serif, system-ui, sans-serif";
    const range = (tr: Trace) => {
      const w = tr.kind === "bars" ? (tr.width ?? 0) / 2 : 0;
      return [Math.max(0, lowerIdx(tr.x, view[0] - w) - 1), Math.min(tr.x.length - 1, lowerIdx(tr.x, view[1] + w) + 1)] as const;
    };

    // Mixed scales: each series fitted to its own visible min..max (drawn as 0..1).
    const scales = new Set(shown.map((tr) => tr.scale ?? tr.unit ?? unit ?? ""));
    const norm = normalize && scales.size > 1;
    const plotted: Trace[] = !norm
      ? shown
      : shown.map((tr) => {
          const [a, b] = range(tr);
          let mn = Infinity;
          let mx = -Infinity;
          for (let i = a; i <= b; i++) {
            for (const y of [tr.y[i]!, tr.lo?.[i], tr.hi?.[i]]) {
              if (y === undefined || !Number.isFinite(y)) continue;
              if (y < mn) mn = y;
              if (y > mx) mx = y;
            }
          }
          const span = mx - mn || 1;
          const f = (arr?: Float64Array) => (arr ? arr.map((y) => (Number.isFinite(mx) ? (y - mn) / span : NaN)) : undefined);
          return { ...tr, kind: tr.kind === "area" ? "line" : tr.kind, y: f(tr.y)!, lo: f(tr.lo), hi: f(tr.hi) };
        });
    const tickFmt = norm ? (y: number) => `${Math.round(y * 100)}%` : yFormat;

    // y range from what's visible (bands, reference lines and bar/area baselines included).
    let lo = Infinity;
    let hi = -Infinity;
    let base = zeroLine && !norm;
    for (const tr of plotted) {
      if (tr.kind === "bars" || tr.kind === "area") base = true;
      const [a, b] = range(tr);
      for (let i = a; i <= b; i++) {
        for (const y of [tr.y[i]!, tr.lo?.[i], tr.hi?.[i]]) {
          if (y === undefined || !Number.isFinite(y)) continue;
          if (y < lo) lo = y;
          if (y > hi) hi = y;
        }
      }
    }
    if (!norm) for (const r of refLines) [lo, hi] = [Math.min(lo, r.y), Math.max(hi, r.y)];
    if (!Number.isFinite(lo)) [lo, hi] = [0, 1];
    if (base) [lo, hi] = [Math.min(lo, 0), Math.max(hi, 0)];
    if (lo === hi) [lo, hi] = [lo - 1, hi + 1];
    const padY = (hi - lo) * 0.08;
    hi += padY;
    if (!(base && lo === 0)) lo -= padY;
    const yToPx = (y: number) => PAD.t + plotH - ((y - lo) / (hi - lo)) * plotH;

    // grid + y labels
    g.strokeStyle = grid;
    g.fillStyle = muted;
    g.lineWidth = 1;
    g.textAlign = "right";
    g.textBaseline = "middle";
    for (const y of niceTicks(lo, hi, Math.max(2, Math.floor(plotH / 32)))) {
      const py = Math.round(yToPx(y)) + 0.5;
      g.beginPath();
      g.moveTo(PAD.l, py);
      g.lineTo(PAD.l + plotW, py);
      g.stroke();
      g.fillText(tickFmt(y), PAD.l - 6, py);
    }
    if (base && lo < 0 && hi > 0) {
      g.strokeStyle = muted;
      g.beginPath();
      g.moveTo(PAD.l, yToPx(0));
      g.lineTo(PAD.l + plotW, yToPx(0));
      g.stroke();
    }
    // x ticks
    g.textAlign = "center";
    g.textBaseline = "top";
    g.strokeStyle = grid;
    const nX = Math.max(2, Math.floor(plotW / 110));
    const xt = time ? timeTicks(view[0], view[1], nX) : { ticks: niceTicks(view[0], view[1], nX), step: 0 };
    for (const x of xt.ticks) {
      const px = Math.round(xToPx(x)) + 0.5;
      g.beginPath();
      g.moveTo(px, PAD.t);
      g.lineTo(px, PAD.t + plotH);
      g.stroke();
      if (showX) g.fillText(xFormat ? xFormat(x) : time ? timeLabel(x, xt.step) : String(x), px, PAD.t + plotH + 4);
    }
    // markers (lap boundaries, events)
    g.setLineDash([4, 4]);
    g.strokeStyle = muted;
    for (const m of markers) {
      if (m < view[0] || m > view[1]) continue;
      const px = Math.round(xToPx(m)) + 0.5;
      g.beginPath();
      g.moveTo(px, PAD.t);
      g.lineTo(px, PAD.t + plotH);
      g.stroke();
    }
    g.setLineDash([]);

    // traces
    g.save();
    g.beginPath();
    g.rect(PAD.l, PAD.t, plotW, plotH);
    g.clip();
    for (const tr of plotted) {
      const [a, b] = range(tr);
      if (b < a || !tr.x.length) continue;
      const col = color(tr.color);
      const kind = tr.kind ?? "line";
      // min/max band
      if (tr.lo && tr.hi) {
        g.fillStyle = col;
        g.globalAlpha = 0.18;
        g.beginPath();
        g.moveTo(xToPx(tr.x[a]!), yToPx(tr.hi[a]!));
        for (let i = a + 1; i <= b; i++) g.lineTo(xToPx(tr.x[i]!), yToPx(tr.hi[i]!));
        for (let i = b; i >= a; i--) g.lineTo(xToPx(tr.x[i]!), yToPx(tr.lo[i]!));
        g.closePath();
        g.fill();
        g.globalAlpha = 1;
      }
      if (kind === "bars") {
        const w = Math.max(1, ((tr.width ?? 0) / (view[1] - view[0] || 1)) * plotW * 0.78);
        g.fillStyle = col;
        for (let i = a; i <= b; i++) {
          const y = tr.y[i]!;
          if (!Number.isFinite(y)) continue;
          const px = xToPx(tr.x[i]!);
          const y0 = yToPx(Math.max(0, lo));
          const y1 = yToPx(y);
          g.fillRect(px - w / 2, Math.min(y0, y1), w, Math.max(1, Math.abs(y0 - y1)));
        }
        continue;
      }
      g.strokeStyle = col;
      g.lineWidth = tr.dash ? 1.6 : 1.8;
      g.setLineDash(tr.dash ? [6, 4] : []);
      g.beginPath();
      let started = false;
      let lastPy = 0;
      const pts: [number, number][] = [];
      const to = (px: number, py: number) => {
        if (!started) g.moveTo(px, py);
        else g.lineTo(px, py);
        started = true;
        lastPy = py;
        if (kind === "area") pts.push([px, py]);
      };
      if (b - a > plotW * 2) {
        // min/max per pixel column
        let colPx = Math.floor(xToPx(tr.x[a]!));
        let mn = Infinity;
        let mx = -Infinity;
        for (let i = a; i <= b; i++) {
          const y = tr.y[i]!;
          const pc = Math.floor(xToPx(tr.x[i]!));
          if (pc !== colPx) {
            if (mn <= mx) {
              to(colPx, yToPx(mn));
              to(colPx, yToPx(mx));
            }
            colPx = pc;
            mn = Infinity;
            mx = -Infinity;
          }
          if (Number.isFinite(y)) {
            if (y < mn) mn = y;
            if (y > mx) mx = y;
          }
        }
        if (mn <= mx) {
          to(colPx, yToPx(mn));
          to(colPx, yToPx(mx));
        }
      } else {
        for (let i = a; i <= b; i++) {
          const y = tr.y[i]!;
          if (!Number.isFinite(y)) {
            started = false; // a gap
            continue;
          }
          const px = xToPx(tr.x[i]!);
          if (kind === "step" && started) g.lineTo(px, lastPy);
          to(px, yToPx(y));
        }
      }
      g.stroke();
      g.setLineDash([]);
      if (kind === "area" && pts.length > 1) {
        g.fillStyle = col;
        g.globalAlpha = 0.16;
        g.beginPath();
        g.moveTo(pts[0]![0], yToPx(Math.max(0, lo)));
        for (const [px, py] of pts) g.lineTo(px, py);
        g.lineTo(pts.at(-1)![0], yToPx(Math.max(0, lo)));
        g.closePath();
        g.fill();
        g.globalAlpha = 1;
      }
    }
    // reference lines (e.g. contracted demand)
    for (const r of norm ? [] : refLines) {
      const py = Math.round(yToPx(r.y)) + 0.5;
      g.strokeStyle = color(r.color);
      g.setLineDash([6, 4]);
      g.lineWidth = 1.4;
      g.beginPath();
      g.moveTo(PAD.l, py);
      g.lineTo(PAD.l + plotW, py);
      g.stroke();
      g.setLineDash([]);
      if (r.label) {
        g.fillStyle = color(r.color);
        g.textAlign = "right";
        g.textBaseline = "bottom";
        g.fillText(r.label, PAD.l + plotW - 4, py - 2);
      }
    }
    g.restore();

    // selection
    if (select) {
      const x0 = Math.min(select.a, select.b);
      g.fillStyle = "rgba(56, 189, 248, 0.15)";
      g.fillRect(x0, PAD.t, Math.abs(select.b - select.a), plotH);
    }

    // header: title + x and values at the cursor
    g.textAlign = "left";
    g.textBaseline = "top";
    g.fillStyle = fg;
    g.font = "600 11px ui-sans-serif, system-ui, sans-serif";
    const head = title ? `${title}${unit ? ` (${unit})` : ""}` : "";
    g.fillText(head, PAD.l, 3);
    let hx = PAD.l + (head ? g.measureText(head).width + 12 : 0);
    g.font = "11px ui-sans-serif, system-ui, sans-serif";
    if (cursor !== null && cursor >= view[0] && cursor <= view[1]) {
      const px = Math.round(xToPx(cursor)) + 0.5;
      g.strokeStyle = fg;
      g.globalAlpha = 0.6;
      g.beginPath();
      g.moveTo(px, PAD.t);
      g.lineTo(px, PAD.t + plotH);
      g.stroke();
      g.globalAlpha = 1;
      const xs = cursorFormat ? cursorFormat(cursor) : time ? timeCursor(cursor) : "";
      if (xs) {
        g.fillStyle = muted;
        g.fillText(xs, hx, 3);
        hx += g.measureText(xs).width + 10;
      }
      shown.forEach((tr, k) => {
        const v = valueAt(tr, cursor);
        if (v === null) return;
        const vy = norm ? valueAt(plotted[k]!, cursor) : v;
        g.fillStyle = color(tr.color);
        if (tr.kind !== "bars" && vy !== null) {
          g.beginPath();
          g.arc(px, yToPx(vy), 3, 0, Math.PI * 2);
          g.fill();
        }
        const u = norm ? (tr.unit ?? "") : !title && unit ? unit : "";
        const txt = `${shown.length > 1 ? `${tr.label} ` : ""}${yFormat(v)}${u ? ` ${u}` : ""}`;
        if (hx + g.measureText(txt).width < width - 4) {
          g.fillText(txt, hx, 3);
          hx += g.measureText(txt).width + 10;
        }
      });
    }
  }, [normalize, shown, view, cursor, width, H, plotW, plotH, title, unit, showX, markers, select, xFormat, cursorFormat, yFormat, xToPx, zeroLine, refLines, time]);

  // Wheel needs a non-passive listener to stop the page from scrolling.
  useEffect(() => {
    const c = canvas.current;
    if (!c) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = c.getBoundingClientRect();
      const anchor = pxToX(e.clientX - rect.left);
      // Horizontal trackpad swipes pan; vertical wheel / pinch zooms.
      if (Math.abs(e.deltaX) > Math.abs(e.deltaY) && !e.ctrlKey) {
        const dx = (e.deltaX / plotW) * (view[1] - view[0]);
        onView(clamp([view[0] + dx, view[1] + dx]));
        return;
      }
      const f = Math.exp(e.deltaY * (e.ctrlKey ? 0.01 : 0.0015));
      onView(clamp([anchor - (anchor - view[0]) * f, anchor + (view[1] - anchor) * f]));
    };
    c.addEventListener("wheel", onWheel, { passive: false });
    return () => c.removeEventListener("wheel", onWheel);
  }, [pxToX, view, clamp, onView, plotW]);

  const localX = (e: React.PointerEvent) => e.clientX - e.currentTarget.getBoundingClientRect().left;

  return (
    <div className="relative w-full select-none">
      {(legend ?? keys.length > 1) && <SeriesChips traces={traces} selection={selection} onToggle={toggle} compact={chipsCompact} dragData={chipDragData} />}
      <canvas
        ref={canvas}
        tabIndex={0}
        style={{ width, height: H, touchAction: "pan-y" }}
        className="block cursor-crosshair rounded outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId);
          pointers.current.set(e.pointerId, localX(e));
          if (pointers.current.size === 2) {
            const [a, b] = [...pointers.current.values()];
            pinch.current = { dist: Math.abs(a! - b!) || 1, view, mid: pxToX((a! + b!) / 2) };
            drag.current = null;
            return;
          }
          drag.current = { mode: e.shiftKey ? "select" : "pan", startPx: localX(e), startView: view };
          if (e.shiftKey) setSelect({ a: localX(e), b: localX(e) });
        }}
        onPointerMove={(e) => {
          const px = localX(e);
          if (pointers.current.has(e.pointerId)) pointers.current.set(e.pointerId, px);
          if (pinch.current && pointers.current.size === 2) {
            const [a, b] = [...pointers.current.values()];
            const f = pinch.current.dist / (Math.abs(a! - b!) || 1);
            const { view: v, mid } = pinch.current;
            onView(clamp([mid - (mid - v[0]) * f, mid + (v[1] - mid) * f]));
            return;
          }
          const d = drag.current;
          if (d?.mode === "pan") {
            const dx = ((px - d.startPx) / plotW) * (d.startView[1] - d.startView[0]);
            onView(clamp([d.startView[0] - dx, d.startView[1] - dx]));
          } else if (d?.mode === "select") {
            setSelect((s) => (s ? { ...s, b: px } : s));
          }
          onCursor(pxToX(Math.min(Math.max(px, PAD.l), PAD.l + plotW)));
        }}
        onPointerUp={(e) => {
          pointers.current.delete(e.pointerId);
          if (pointers.current.size < 2) pinch.current = null;
          if (drag.current?.mode === "select" && select && Math.abs(select.b - select.a) > 6) {
            const a = pxToX(Math.min(select.a, select.b));
            const b = pxToX(Math.max(select.a, select.b));
            onView(clamp([a, b]));
          }
          drag.current = null;
          setSelect(null);
        }}
        onPointerCancel={(e) => {
          pointers.current.delete(e.pointerId);
          pinch.current = null;
          drag.current = null;
          setSelect(null);
        }}
        onPointerLeave={() => onCursor(null)}
        onDoubleClick={() => onView(full)}
        onKeyDown={(e) => {
          const span = view[1] - view[0];
          const k = e.key;
          if (k === "ArrowLeft" || k === "ArrowRight") onView(clamp([view[0] + (k === "ArrowLeft" ? -0.1 : 0.1) * span, view[1] + (k === "ArrowLeft" ? -0.1 : 0.1) * span]));
          else if (k === "+" || k === "=") onView(clamp([view[0] + span * 0.15, view[1] - span * 0.15]));
          else if (k === "-") onView(clamp([view[0] - span * 0.2, view[1] + span * 0.2]));
          else if (k === "0" || k === "Escape") onView(full);
          else return;
          e.preventDefault();
        }}
      />
    </div>
  );
}
