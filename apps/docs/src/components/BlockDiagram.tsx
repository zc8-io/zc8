// Block diagrams for the "How it works" pages (D87): rendered to inline SVG at build time (no client script),
// colours from Starlight's theme variables, so they follow light/dark. A diagram is a grid: each block sits in a
// column/row cell (optionally spanning several), arrows join block edges with right-angle paths. Content lives in
// src/diagrams (one structure, labels in en and pt-BR), so both languages always show the same picture.
import { DIAGRAMS, type Diagram, type Lang, type Kind } from "../diagrams";

const CW = 176; // cell width
const CH = 70; // cell height
const GX = 92; // gap between columns
const GY = 42; // gap between rows
const PAD = 16;

const FILL: Record<Kind, { fill: string; stroke: string; text: string }> = {
  core: { fill: "color-mix(in srgb, var(--sl-color-accent) 16%, var(--sl-color-bg))", stroke: "var(--sl-color-accent)", text: "var(--sl-color-white)" },
  store: { fill: "color-mix(in srgb, var(--sl-color-gray-5) 55%, var(--sl-color-bg))", stroke: "var(--sl-color-gray-3)", text: "var(--sl-color-white)" },
  bus: { fill: "color-mix(in srgb, #a855f7 16%, var(--sl-color-bg))", stroke: "#a855f7", text: "var(--sl-color-white)" },
  agent: { fill: "color-mix(in srgb, #22c55e 14%, var(--sl-color-bg))", stroke: "#22c55e", text: "var(--sl-color-white)" },
  ext: { fill: "color-mix(in srgb, #f59e0b 14%, var(--sl-color-bg))", stroke: "#f59e0b", text: "var(--sl-color-white)" },
  user: { fill: "var(--sl-color-bg)", stroke: "var(--sl-color-gray-3)", text: "var(--sl-color-white)" },
};

const LEGEND: Record<Lang, Record<Kind, string>> = {
  en: { core: "zc8 service", store: "storage", bus: "NATS", agent: "zc8 agent", ext: "external system", user: "people / devices" },
  "pt-BR": { core: "serviço do zc8", store: "armazenamento", bus: "NATS", agent: "agente do zc8", ext: "sistema externo", user: "pessoas / dispositivos" },
};

type Box = { x: number; y: number; w: number; h: number };

function box(n: Diagram["nodes"][number]): Box {
  const w = (n.span ?? 1) * CW + ((n.span ?? 1) - 1) * GX;
  const h = (n.rows ?? 1) * CH + ((n.rows ?? 1) - 1) * GY;
  return { x: PAD + n.col * (CW + GX), y: PAD + n.row * (CH + GY), w, h };
}

// Right-angle path between two blocks: leave/enter by the sides facing each other.
function route(a: Box, b: Box): { d: string; lx: number; ly: number; room: number } {
  const acx = a.x + a.w / 2, acy = a.y + a.h / 2, bcx = b.x + b.w / 2, bcy = b.y + b.h / 2;
  const overlapX = a.x < b.x + b.w && b.x < a.x + a.w;
  if (overlapX) {
    // stacked: vertical line at the shared middle
    const x = (Math.max(a.x, b.x) + Math.min(a.x + a.w, b.x + b.w)) / 2;
    const [y1, y2] = acy < bcy ? [a.y + a.h, b.y] : [a.y, b.y + b.h];
    return { d: `M${x},${y1} V${y2}`, lx: x, ly: (y1 + y2) / 2, room: Infinity };
  }
  const [x1, x2] = acx < bcx ? [a.x + a.w, b.x] : [a.x, b.x + b.w];
  const overlapY = a.y < b.y + b.h && b.y < a.y + a.h;
  if (overlapY) {
    const y = (Math.max(a.y, b.y) + Math.min(a.y + a.h, b.y + b.h)) / 2;
    return { d: `M${x1},${y} H${x2}`, lx: (x1 + x2) / 2, ly: y, room: Math.abs(x2 - x1) - 10 };
  }
  const mx = (x1 + x2) / 2;
  return { d: `M${x1},${acy} H${mx} V${bcy} H${x2}`, lx: mx, ly: (acy + bcy) / 2, room: Math.abs(x2 - x1) - 10 };
}

function lines(text: string, max = 24): string[] {
  const out: string[] = [];
  for (const part of text.split("\n")) {
    let cur = "";
    for (const w of part.split(" ")) {
      if ((cur + " " + w).trim().length > max && cur) {
        out.push(cur);
        cur = w;
      } else cur = (cur + " " + w).trim();
    }
    if (cur) out.push(cur);
  }
  return out;
}

export default function BlockDiagram({ name, lang = "en" }: { name: keyof typeof DIAGRAMS; lang?: Lang }) {
  const raw = DIAGRAMS[name](lang);
  // The docs' content column is narrow: a diagram wider than 4 columns is drawn top-to-bottom instead (rows and
  // columns swapped), so its text stays readable without shrinking.
  const rawCols = Math.max(...raw.nodes.map((n) => n.col + (n.span ?? 1)));
  const rawRows = Math.max(...raw.nodes.map((n) => n.row + (n.rows ?? 1)));
  const dg: Diagram = rawCols > 4 && rawCols > rawRows ? { ...raw, nodes: raw.nodes.map((n) => ({ ...n, col: n.row, row: n.col, span: n.rows, rows: n.span })) } : raw;
  const boxes = new Map(dg.nodes.map((n) => [n.id, box(n)]));
  const cols = Math.max(...dg.nodes.map((n) => n.col + (n.span ?? 1)));
  const rows = Math.max(...dg.nodes.map((n) => n.row + (n.rows ?? 1)));
  const W = PAD * 2 + cols * CW + (cols - 1) * GX;
  const H = PAD * 2 + rows * CH + (rows - 1) * GY;
  const used = [...new Set(dg.nodes.map((n) => n.kind ?? "core"))];
  const id = `dg-${name}`;
  return (
    <figure className="block-diagram not-content" aria-labelledby={`${id}-cap`}>
      <div className="block-diagram-scroll">
        <svg viewBox={`0 0 ${W} ${H}`} width={W} height={H} role="img" aria-labelledby={`${id}-title`} style={{ maxWidth: "100%", height: "auto", minWidth: Math.round(W * 0.74) }}>
          <title id={`${id}-title`}>{dg.title}</title>
          <defs>
            <marker id={`${id}-arrow`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
              <path d="M0,0 L10,5 L0,10 z" fill="var(--sl-color-gray-3)" />
            </marker>
          </defs>
          {dg.groups?.map((g) => {
            const bs = g.ids.map((i) => boxes.get(i)!).filter(Boolean);
            const x = Math.min(...bs.map((b) => b.x)) - 8, y = Math.min(...bs.map((b) => b.y)) - 22;
            const x2 = Math.max(...bs.map((b) => b.x + b.w)) + 8, y2 = Math.max(...bs.map((b) => b.y + b.h)) + 8;
            return (
              <g key={g.label}>
                <rect x={x} y={y} width={x2 - x} height={y2 - y} rx={12} fill="none" stroke="var(--sl-color-gray-4)" strokeDasharray="4 4" />
                <text x={x + 10} y={y + 14} fontSize={12} fontWeight={600} fill="var(--sl-color-gray-3)">{g.label}</text>
              </g>
            );
          })}
          {dg.edges.map((e, i) => {
            const a = boxes.get(e.from), b = boxes.get(e.to);
            if (!a || !b) return null;
            const r = route(a, b);
            return (
              <g key={i}>
                <path d={r.d} fill="none" stroke="var(--sl-color-gray-3)" strokeWidth={1.4} strokeDasharray={e.dashed ? "5 4" : undefined} markerEnd={`url(#${id}-arrow)`} markerStart={e.both ? `url(#${id}-arrow)` : undefined} />
                {e.label && (() => {
                  // a label in a gap between columns wraps to fit it (vertical arrows have the room)
                  const ls = lines(e.label, Math.max(4, Math.floor(r.room / 6.6)));
                  const w = Math.max(...ls.map((t) => t.length)) * 6.6 + 8;
                  const h = ls.length * 13 + 4;
                  return (
                    <g>
                      <rect x={r.lx - w / 2} y={r.ly - h / 2} width={w} height={h} rx={4} fill="var(--sl-color-bg-nav)" />
                      {ls.map((t, k) => (
                        <text key={k} x={r.lx} y={r.ly - h / 2 + 12 + k * 13} textAnchor="middle" fontSize={11} fill="var(--sl-color-gray-2)" fontFamily="var(--sl-font-mono, monospace)">{t}</text>
                      ))}
                    </g>
                  );
                })()}
              </g>
            );
          })}
          {dg.nodes.map((n) => {
            const b = boxes.get(n.id)!;
            const c = FILL[n.kind ?? "core"];
            const title = lines(n.label, Math.round(b.w / 9));
            const sub = n.sub ? lines(n.sub, Math.round(b.w / 7)) : [];
            const total = title.length * 17 + sub.length * 14;
            let y = b.y + b.h / 2 - total / 2 + 13;
            return (
              <g key={n.id}>
                <rect x={b.x} y={b.y} width={b.w} height={b.h} rx={10} fill={c.fill} stroke={c.stroke} strokeWidth={1.4} />
                {title.map((t) => {
                  const el = <text key={`t${y}`} x={b.x + b.w / 2} y={y} textAnchor="middle" fontSize={15} fontWeight={600} fill={c.text}>{t}</text>;
                  y += 17;
                  return el;
                })}
                {sub.map((t) => {
                  const el = <text key={`s${y}`} x={b.x + b.w / 2} y={y} textAnchor="middle" fontSize={12} fill="var(--sl-color-gray-2)">{t}</text>;
                  y += 14;
                  return el;
                })}
              </g>
            );
          })}
        </svg>
      </div>
      <figcaption id={`${id}-cap`}>
        <span className="block-diagram-legend">
          {used.map((k) => (
            <span key={k}>
              <i style={{ background: FILL[k].fill, borderColor: FILL[k].stroke }} /> {LEGEND[lang][k]}
            </span>
          ))}
        </span>
        {dg.caption}
      </figcaption>
    </figure>
  );
}
