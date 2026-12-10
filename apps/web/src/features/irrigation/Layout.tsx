import { useRef, type PointerEvent, type ReactNode } from "react";
import { fmtNumber } from "@/i18n";
import { KIND_COLOR, KIND_ICON, STATUS_COLOR, type Hit } from "./glyphs";
import {
  flowLh,
  pressurizedPipes,
  readingsOf,
  valveOpen,
  zoneMoisture,
  zoneStatus,
  type Background,
  type Element,
  type Live,
  type Pipe,
  type Pt,
  type Zone,
} from "@/lib/irrigation";

// The site drawn in meters (DECISIONS.md D51): background (soccer pitch, plot, blank grid), zones,
// pipes (blue when they can carry water, moving dashes while a meter upstream shows flow), and the
// elements with their latest values. Used read-only (live view) and by the editor, which handles the
// pointer events it reports.

type Props = {
  background: Background;
  width: number;
  length: number;
  elements: Element[];
  pipes: Pipe[];
  zones: Zone[];
  live?: Live;
  selected?: { kind: "element" | "pipe" | "zone"; id: string } | null;
  // editor overlays
  draft?: { points: Pt[]; kind: "pipe" | "zone"; from?: string } | null;
  onPointerDown?: (hit: Hit, e: PointerEvent) => void;
  onPointerMove?: (at: Pt, e: PointerEvent) => void;
  onPointerUp?: (at: Pt, e: PointerEvent) => void;
  className?: string;
};

export function SiteLayout({ background, width: W, length: L, elements, pipes, zones, live, selected, draft, onPointerDown, onPointerMove, onPointerUp, className }: Props) {
  const svg = useRef<SVGSVGElement>(null);
  const r = Math.max(W, L) / 70; // element radius, in meters
  const byId = new Map(elements.map((e) => [e.id, e]));
  const { reached, flowing } = pressurizedPipes(elements, pipes, live);
  const toMeters = (e: PointerEvent): Pt => {
    const m = svg.current?.getScreenCTM();
    if (!m) return [0, 0];
    const p = new DOMPoint(e.clientX, e.clientY).matrixTransform(m.inverse());
    return [p.x, p.y];
  };
  const down = (hit: Omit<Hit, "at">) => (e: PointerEvent) => {
    if (!onPointerDown) return;
    e.stopPropagation();
    onPointerDown({ ...hit, at: toMeters(e) }, e);
  };
  const pad = r * 2;

  return (
    <svg
      ref={svg}
      viewBox={`${-pad} ${-pad} ${W + 2 * pad} ${L + 2 * pad}`}
      className={className ?? "h-auto w-full touch-none select-none"}
      role="img"
      onPointerDown={(e) => onPointerDown?.({ kind: "canvas", at: toMeters(e) }, e)}
      onPointerMove={(e) => onPointerMove?.(toMeters(e), e)}
      onPointerUp={(e) => onPointerUp?.(toMeters(e), e)}
    >
      <style>{`@keyframes irr-flow { to { stroke-dashoffset: -${(r * 2).toFixed(2)}; } } .irr-flow { animation: irr-flow 0.8s linear infinite; }`}</style>
      <BackgroundLayer kind={background} W={W} L={L} />

      {zones.map((z) => {
        const m = zoneMoisture(z, elements, live);
        const st = zoneStatus(z, m.avg);
        const sel = selected?.kind === "zone" && selected.id === z.id;
        const c = z.color ?? "#0ea5e9";
        const [cx, cy] = centroid(z.polygon);
        return (
          <g key={z.id} onPointerDown={down({ kind: "zone", id: z.id })} className={onPointerDown ? "cursor-pointer" : undefined}>
            <polygon points={z.polygon.map((p) => p.join(",")).join(" ")} fill={c} fillOpacity={sel ? 0.28 : 0.14} stroke={c} strokeWidth={sel ? r * 0.25 : r * 0.12} strokeDasharray={`${r} ${r * 0.5}`} />
            <text x={cx} y={cy - r * 0.4} textAnchor="middle" fontSize={r * 1.1} fontWeight={600} fill="#fff" stroke="#0f172a" strokeOpacity={0.55} strokeWidth={r * 0.18} paintOrder="stroke">
              {z.name}
            </text>
            {m.avg !== null && (
              <text x={cx} y={cy + r * 1.1} textAnchor="middle" fontSize={r * 1.2} fontWeight={700} fill={STATUS_COLOR[st]} stroke="#fff" strokeWidth={r * 0.2} paintOrder="stroke">
                {fmtNumber(m.avg, { maximumFractionDigits: 1 })}%
              </text>
            )}
          </g>
        );
      })}

      {pipes.map((p) => {
        const a = byId.get(p.from);
        const b = byId.get(p.to);
        if (!a || !b) return null;
        const pts: Pt[] = [[a.x, a.y], ...(p.bends ?? []), [b.x, b.y]];
        const sel = selected?.kind === "pipe" && selected.id === p.id;
        const on = reached.has(p.id);
        const moving = flowing.has(p.id);
        const d = pts.map((q) => q.join(",")).join(" ");
        return (
          <g key={p.id} onPointerDown={down({ kind: "pipe", id: p.id })} className={onPointerDown ? "cursor-pointer" : undefined}>
            <polyline points={d} fill="none" stroke="transparent" strokeWidth={r * 1.2} />
            <polyline points={d} fill="none" stroke={sel ? "#f97316" : on ? "#0284c7" : "#94a3b8"} strokeWidth={r * (sel ? 0.45 : 0.32)} strokeLinejoin="round" strokeLinecap="round" />
            {moving && <polyline points={d} fill="none" stroke="#e0f2fe" strokeWidth={r * 0.16} strokeDasharray={`${r * 0.6} ${r * 1.4}`} className="irr-flow" />}
          </g>
        );
      })}

      {draft && draft.points.length > 0 && (
        <polyline
          points={[...(draft.from && byId.get(draft.from) ? [[byId.get(draft.from)!.x, byId.get(draft.from)!.y] as Pt] : []), ...draft.points].map((q) => q.join(",")).join(" ")}
          fill="none"
          stroke="#f97316"
          strokeWidth={r * 0.25}
          strokeDasharray={`${r * 0.6} ${r * 0.4}`}
        />
      )}
      {draft?.kind === "zone" && draft.points.map((q, i) => <circle key={i} cx={q[0]} cy={q[1]} r={r * (i === 0 ? 0.6 : 0.35)} fill="#f97316" />)}

      {/* sprinkler throw first, under every element */}
      {elements
        .filter((e) => e.kind === "sprinkler" && (e.config.radius ?? 0) > 0)
        .map((e) => (
          <circle key={`throw-${e.id}`} cx={e.x} cy={e.y} r={e.config.radius} fill="#38bdf8" fillOpacity={0.08} stroke="#0284c7" strokeOpacity={0.35} strokeWidth={r * 0.06} strokeDasharray={`${r * 0.3} ${r * 0.3}`} pointerEvents="none" />
        ))}

      {elements.map((e) => (
        <ElementGlyph key={e.id} e={e} r={r} live={live} selected={selected?.kind === "element" && selected.id === e.id} onPointerDown={down({ kind: "element", id: e.id })} interactive={!!onPointerDown} />
      ))}

      {selected?.kind === "zone" &&
        onPointerDown &&
        zones
          .find((z) => z.id === selected.id)
          ?.polygon.map((q, i) => (
            <circle key={i} cx={q[0]} cy={q[1]} r={r * 0.5} fill="#fff" stroke="#f97316" strokeWidth={r * 0.15} className="cursor-move" onPointerDown={down({ kind: "vertex", id: selected.id, index: i })} />
          ))}
    </svg>
  );
}

function ElementGlyph({ e, r, live, selected, onPointerDown, interactive }: { e: Element; r: number; live?: Live; selected: boolean; onPointerDown: (ev: PointerEvent) => void; interactive: boolean }) {
  const Icon = KIND_ICON[e.kind];
  let color = KIND_COLOR[e.kind];
  let label: ReactNode = null;
  const rd = readingsOf(live, e.id);
  if (e.kind === "valve") {
    const open = valveOpen(live, e);
    color = open === null ? KIND_COLOR.valve : open ? "#16a34a" : "#dc2626";
  } else if (e.kind === "soil") {
    const pcts = rd.filter((x) => x.pct !== null);
    if (pcts.length) label = pcts.map((x) => `${fmtNumber(x.pct!, { maximumFractionDigits: 0 })}%`).join(" · ");
    else if (rd.some((x) => x.v !== null)) label = rd.filter((x) => x.type === "soil_moisture_raw" && x.v !== null).map((x) => fmtNumber(x.v!, { maximumFractionDigits: 0 })).join(" · ") || null;
  } else if (e.kind === "hydrometer") {
    const f = flowLh(live, e);
    if (f !== null) label = `${fmtNumber(f, { maximumFractionDigits: 0 })} L/h`;
  } else if (e.kind === "pressure") {
    const p = rd.find((x) => x.type === "water_pressure" && x.v !== null);
    if (p) label = `${fmtNumber(p.v!, { maximumFractionDigits: 2 })}`;
  } else if (e.kind === "weather") {
    const tmp = rd.find((x) => x.type === "air_temp" && x.v !== null);
    if (tmp) label = `${fmtNumber(tmp.v!, { maximumFractionDigits: 1 })} °C`;
  }
  const unbound = (e.kind === "soil" || e.kind === "hydrometer" || e.kind === "pressure" || e.kind === "weather") && !e.deviceId;
  const s = e.kind === "sprinkler" ? r * 0.75 : r;
  return (
    <g transform={`translate(${e.x} ${e.y})`} onPointerDown={onPointerDown} className={interactive ? "cursor-pointer" : undefined}>
      <title>{e.name}</title>
      {selected && <circle r={s * 1.5} fill="none" stroke="#f97316" strokeWidth={r * 0.2} />}
      {e.kind === "valve" ? (
        <rect x={-s * 0.9} y={-s * 0.9} width={s * 1.8} height={s * 1.8} rx={s * 0.3} transform="rotate(45)" fill={color} stroke="#fff" strokeWidth={r * 0.12} />
      ) : (
        <circle r={s} fill={color} stroke="#fff" strokeWidth={r * 0.12} strokeDasharray={unbound ? `${r * 0.25} ${r * 0.2}` : undefined} fillOpacity={unbound ? 0.55 : 1} />
      )}
      <Icon x={-s * 0.6} y={-s * 0.6} width={s * 1.2} height={s * 1.2} color="#fff" strokeWidth={2.4} pointerEvents="none" />
      {label && (
        <text y={s + r * 1.05} textAnchor="middle" fontSize={r * 0.95} fontWeight={600} fill="#0f172a" stroke="#fff" strokeWidth={r * 0.22} paintOrder="stroke" pointerEvents="none">
          {label}
        </text>
      )}
    </g>
  );
}

const centroid = (poly: Pt[]): Pt => [poly.reduce((s, p) => s + p[0], 0) / poly.length, poly.reduce((s, p) => s + p[1], 0) / poly.length];

function BackgroundLayer({ kind, W, L }: { kind: Background; W: number; L: number }) {
  if (kind === "soccer") return <Pitch W={W} L={L} />;
  const step = Math.max(W, L) > 200 ? 10 : 5;
  const lines: ReactNode[] = [];
  for (let x = step; x < W; x += step) lines.push(<line key={`x${x}`} x1={x} y1={0} x2={x} y2={L} />);
  for (let y = step; y < L; y += step) lines.push(<line key={`y${y}`} x1={0} y1={y} x2={W} y2={y} />);
  return (
    <g>
      <rect width={W} height={L} className={kind === "plot" ? "fill-amber-100 dark:fill-amber-950" : "fill-muted"} />
      <g className={kind === "plot" ? "stroke-amber-300 dark:stroke-amber-800" : "stroke-border"} strokeWidth={Math.max(W, L) / 900}>
        {lines}
      </g>
      <rect width={W} height={L} fill="none" className="stroke-muted-foreground" strokeWidth={Math.max(W, L) / 400} />
    </g>
  );
}

// A football pitch (IFAB Law 1 markings) inside the site, with the run-off around it when the site
// is at least 10 m larger than a 100 x 64 m pitch.
function Pitch({ W, L }: { W: number; L: number }) {
  const m = W >= 110 && L >= 74 ? 5 : 0;
  const pw = W - 2 * m;
  const pl = L - 2 * m;
  const lw = Math.max(W, L) / 500;
  const stripes: ReactNode[] = [];
  const sw = pw / 12;
  for (let i = 0; i < 12; i += 2) stripes.push(<rect key={i} x={m + i * sw} y={m} width={sw} height={pl} className="fill-emerald-700/90 dark:fill-emerald-900" />);
  const cy = m + pl / 2;
  const box = (x: number, dir: 1 | -1) => {
    const pa = Math.min(16.5, pw / 6);
    const ga = Math.min(5.5, pw / 18);
    const paw = Math.min(40.32, pl * 0.6);
    const gaw = Math.min(18.32, pl * 0.3);
    const spot = x + dir * Math.min(11, pa * 0.66);
    const arcR = 9.15;
    const dx = pa - Math.min(11, pa * 0.66);
    const dy = Math.sqrt(Math.max(0, arcR * arcR - dx * dx));
    return (
      <g>
        <rect x={dir > 0 ? x : x - pa} y={cy - paw / 2} width={pa} height={paw} />
        <rect x={dir > 0 ? x : x - ga} y={cy - gaw / 2} width={ga} height={gaw} />
        <rect x={dir > 0 ? x - 2 : x} y={cy - 3.66} width={2} height={7.32} />
        <circle cx={spot} cy={cy} r={lw * 1.5} className="fill-white" />
        {dy > 0 && <path d={`M ${x + dir * pa} ${cy - dy} A ${arcR} ${arcR} 0 0 ${dir > 0 ? 1 : 0} ${x + dir * pa} ${cy + dy}`} />}
      </g>
    );
  };
  return (
    <g>
      <rect width={W} height={L} className="fill-emerald-800 dark:fill-emerald-950" />
      <rect x={m} y={m} width={pw} height={pl} className="fill-emerald-600 dark:fill-emerald-800" />
      {stripes}
      <g fill="none" className="stroke-white" strokeWidth={lw} strokeOpacity={0.9}>
        <rect x={m} y={m} width={pw} height={pl} />
        <line x1={m + pw / 2} y1={m} x2={m + pw / 2} y2={m + pl} />
        <circle cx={m + pw / 2} cy={cy} r={Math.min(9.15, pl / 6)} />
        <circle cx={m + pw / 2} cy={cy} r={lw * 1.5} className="fill-white" />
        {box(m, 1)}
        {box(m + pw, -1)}
        {[
          [m, m, 0],
          [m + pw, m, 90],
          [m + pw, m + pl, 180],
          [m, m + pl, 270],
        ].map(([x, y, rot]) => (
          <path key={`${x}-${y}`} d="M 1 0 A 1 1 0 0 1 0 1" transform={`translate(${x} ${y}) rotate(${rot})`} />
        ))}
      </g>
    </g>
  );
}
