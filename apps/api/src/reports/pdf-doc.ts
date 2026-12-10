// A small layout engine over pdf-lib for the report templates (src/reports/templates): branded
// header, summary boxes, paginated tables and vector charts drawn natively (crisp at any zoom, no
// SVG rasterizing or system fonts needed). A4 portrait.
import { PDFDocument, rgb, StandardFonts, type PDFFont, type PDFPage, type RGB } from "pdf-lib";
import type { Tick } from "./axis";

const W = 595.28;
const H = 841.89;
const M = 40; // margin
const CONTENT_W = W - 2 * M;

const C = {
  brand: rgb(0.13, 0.45, 0.5), // the web theme's teal
  brandSoft: rgb(0.9, 0.95, 0.95),
  text: rgb(0.15, 0.17, 0.2),
  muted: rgb(0.45, 0.48, 0.52),
  line: rgb(0.86, 0.88, 0.9),
  zebra: rgb(0.965, 0.97, 0.975),
  white: rgb(1, 1, 1),
  warn: rgb(0.7, 0.35, 0.05),
  range: rgb(0.62, 0.8, 0.82),
};
export const SERIES_COLORS: RGB[] = [
  rgb(0.13, 0.45, 0.5),
  rgb(0.85, 0.45, 0.15),
  rgb(0.3, 0.55, 0.25),
  rgb(0.55, 0.3, 0.6),
  rgb(0.8, 0.25, 0.3),
  rgb(0.2, 0.4, 0.75),
];

// The standard PDF fonts only encode Windows-1252: map common typography, drop the rest.
const CP1252_EXTRA = "€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ";
const REPLACE: Record<string, string> = { "≥": ">=", "≤": "<=", "→": "->", "←": "<-", "≠": "!=", "³": "³", "²": "²" };
export function safe(s: string): string {
  let out = "";
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    if ((c >= 0x20 && c <= 0x7e) || (c >= 0xa0 && c <= 0xff) || CP1252_EXTRA.includes(ch)) out += ch;
    else if (REPLACE[ch]) out += REPLACE[ch];
    else if (ch === "\n" || ch === "\t") out += " ";
    else out += "?";
  }
  return out;
}

// fit "shrink": the text is never cut -- the font shrinks (down to 4.5pt) until it fits, for
// identifiers that must stay whole (DevEUIs, MACs).
export type Column = { title: string; width: number; align?: "left" | "right"; fit?: "shrink" };

export class ReportDoc {
  private constructor(
    readonly pdf: PDFDocument,
    readonly font: PDFFont,
    readonly bold: PDFFont,
    private header: { org: string; title: string; subtitle: string },
    private footer: { left: string; page: (n: number, total: number) => string },
  ) {}
  page!: PDFPage;
  y = 0;

  static async create(header: { org: string; title: string; subtitle: string }, footer: ReportDoc["footer"]) {
    const pdf = await PDFDocument.create();
    pdf.setTitle(safe(`${header.title} — ${header.org}`));
    pdf.setProducer("zc8");
    pdf.setCreator("zc8 reports");
    const doc = new ReportDoc(pdf, await pdf.embedFont(StandardFonts.Helvetica), await pdf.embedFont(StandardFonts.HelveticaBold), header, footer);
    doc.newPage(true);
    return doc;
  }

  newPage(first = false) {
    this.page = this.pdf.addPage([W, H]);
    if (first) {
      this.page.drawRectangle({ x: 0, y: H - 92, width: W, height: 92, color: C.brand });
      this.draw(this.header.org.toUpperCase(), M, H - 34, { size: 9, color: C.white, bold: true });
      this.draw(this.header.title, M, H - 58, { size: 18, color: C.white, bold: true });
      this.draw(this.header.subtitle, M, H - 78, { size: 9, color: C.white });
      this.y = H - 116;
    } else {
      this.page.drawRectangle({ x: 0, y: H - 30, width: W, height: 30, color: C.brand });
      this.draw(`${this.header.org} · ${this.header.title}`, M, H - 19, { size: 8, color: C.white });
      this.y = H - 54;
    }
  }

  ensure(height: number) {
    if (this.y - height < 50) this.newPage();
  }

  // Keep a block of about `height` together: a new page when it doesn't fit here but would on a
  // fresh one (taller blocks just start where they are).
  keepTogether(height: number) {
    if (this.y - height < 50 && height <= H - 54 - 50) this.newPage();
  }

  draw(text: string, x: number, y: number, o: { size?: number; color?: RGB; bold?: boolean; maxWidth?: number } = {}) {
    const size = o.size ?? 10;
    const font = o.bold ? this.bold : this.font;
    let t = safe(text);
    if (o.maxWidth) while (t.length > 1 && font.widthOfTextAtSize(t, size) > o.maxWidth) t = `${t.slice(0, -2)}…`;
    this.page.drawText(t, { x, y, size, font, color: o.color ?? C.text });
  }

  width(text: string, size = 10, bold = false) {
    return (bold ? this.bold : this.font).widthOfTextAtSize(safe(text), size);
  }

  heading(text: string) {
    this.ensure(40);
    this.y -= 8;
    this.draw(text, M, this.y, { size: 13, bold: true, color: C.brand });
    this.y -= 6;
    this.page.drawLine({ start: { x: M, y: this.y }, end: { x: W - M, y: this.y }, thickness: 0.6, color: C.line });
    this.y -= 16;
  }

  // Wrapped paragraph.
  paragraph(text: string, o: { size?: number; color?: RGB; warn?: boolean } = {}) {
    const size = o.size ?? 9;
    const words = safe(text).split(/\s+/);
    let line = "";
    const lines: string[] = [];
    for (const w of words) {
      const next = line ? `${line} ${w}` : w;
      if (this.font.widthOfTextAtSize(next, size) > CONTENT_W && line) {
        lines.push(line);
        line = w;
      } else line = next;
    }
    if (line) lines.push(line);
    for (const l of lines) {
      this.ensure(size + 4);
      this.draw(l, M, this.y, { size, color: o.color ?? (o.warn ? C.warn : C.muted) });
      this.y -= size + 4;
    }
    this.y -= 4;
  }

  // A row of highlighted figures.
  boxes(items: { label: string; value: string }[]) {
    const gap = 10;
    const bw = (CONTENT_W - gap * (items.length - 1)) / items.length;
    const bh = 54;
    this.ensure(bh + 12);
    items.forEach((it, i) => {
      const x = M + i * (bw + gap);
      this.page.drawRectangle({ x, y: this.y - bh, width: bw, height: bh, color: C.brandSoft, borderColor: C.line, borderWidth: 0.6 });
      this.draw(it.label.toUpperCase(), x + 10, this.y - 17, { size: 7.5, color: C.muted, bold: true, maxWidth: bw - 20 });
      // Shrink rather than cut a figure ("199.465 pulses"); cut only below 9pt.
      let size = 15;
      while (size > 9 && this.width(it.value, size, true) > bw - 20) size -= 0.5;
      this.draw(it.value, x + 10, this.y - 40, { size, bold: true, maxWidth: bw - 20 });
    });
    this.y -= bh + 16;
  }

  // Key/value lines (e.g. selection details).
  pairs(items: [string, string][]) {
    for (const [k, v] of items) {
      this.ensure(14);
      this.draw(`${k}:`, M, this.y, { size: 9, bold: true });
      this.draw(v, M + 110, this.y, { size: 9, maxWidth: CONTENT_W - 110 });
      this.y -= 14;
    }
    this.y -= 6;
  }

  // Paginated table; widths are fractions of the content width. The header repeats on each page.
  table(columns: Column[], rows: string[][], o: { size?: number } = {}) {
    const size = o.size ?? 8.5;
    const rowH = size + 8;
    const total = columns.reduce((a, c) => a + c.width, 0);
    const widths = columns.map((c) => (c.width / total) * CONTENT_W);
    const header = () => {
      this.ensure(rowH * 2);
      this.page.drawRectangle({ x: M, y: this.y - rowH + 4, width: CONTENT_W, height: rowH, color: C.brand });
      let x = M;
      columns.forEach((c, i) => {
        this.cell(c.title, x, widths[i]!, c.align, { size, color: C.white, bold: true, shrink: true });
        x += widths[i]!;
      });
      this.y -= rowH;
    };
    header();
    rows.forEach((row, r) => {
      if (this.y - rowH < 50) {
        this.newPage();
        header();
      }
      if (r % 2 === 1) this.page.drawRectangle({ x: M, y: this.y - rowH + 4, width: CONTENT_W, height: rowH, color: C.zebra });
      let x = M;
      row.forEach((v, i) => {
        this.cell(v, x, widths[i]!, columns[i]!.align, { size, shrink: columns[i]!.fit === "shrink" });
        x += widths[i]!;
      });
      this.y -= rowH;
    });
    this.y -= 10;
  }

  private cell(text: string, x: number, w: number, align: Column["align"], o: { size: number; color?: RGB; bold?: boolean; shrink?: boolean }) {
    const pad = 4;
    let t = safe(text);
    const font = o.bold ? this.bold : this.font;
    let size = o.size;
    if (o.shrink) while (size > 4.5 && font.widthOfTextAtSize(t, size) > w - 2 * pad) size -= 0.25;
    else while (t.length > 1 && font.widthOfTextAtSize(t, size) > w - 2 * pad) t = `${t.slice(0, -2)}…`;
    const tw = font.widthOfTextAtSize(t, size);
    this.page.drawText(t, { x: align === "right" ? x + w - pad - tw : x + pad, y: this.y - o.size + 2, size, font, color: o.color ?? C.text });
  }

  // Vertical bars, one per label (e.g. daily consumption).
  // xTicks picks which bars get a label (src/reports/axis.ts), given each bar's center and a text measure.
  barChart(o: { title: string; values: number[]; unit: string; fmt: (n: number) => string; xTicks: (pos: (i: number) => number, measure: (s: string) => number) => Tick[] }) {
    const h = 170;
    this.ensure(h + 34);
    this.draw(o.title, M, this.y, { size: 10, bold: true });
    this.y -= 12;
    const top = this.y;
    const left = M + 42;
    const plotW = CONTENT_W - 42;
    const plotH = h - 26;
    const max = Math.max(...o.values, 0) || 1;
    this.axis(left, top, plotW, plotH, max, o.fmt, o.unit);
    const n = o.values.length || 1;
    const slot = plotW / n;
    const bw = Math.max(1, slot * 0.7);
    o.values.forEach((v, i) => {
      const bh = (v / max) * plotH;
      if (bh > 0) this.page.drawRectangle({ x: left + i * slot + (slot - bw) / 2, y: top - plotH, width: bw, height: bh, color: C.brand });
    });
    this.xLabels(o.xTicks((i) => left + i * slot + slot / 2, (l) => this.width(l, 6.5)), top - plotH, left, left + plotW);
    this.y = top - h - 8;
  }

  // One slot per day: a band from the day's minimum to its maximum with a tick at its average
  // (instantaneous readings over weeks: the daily shape a raw line hides). null = no readings that day.
  rangeChart(o: {
    title: string;
    values: ({ lo: number; avg: number; hi: number } | null)[];
    unit: string;
    fmt: (n: number) => string;
    xTicks: (pos: (i: number) => number, measure: (s: string) => number) => Tick[];
    legend: { range: string; avg: string };
  }) {
    const h = 170;
    this.ensure(h + 46);
    this.draw(o.title, M, this.y, { size: 10, bold: true });
    this.y -= 12;
    const top = this.y;
    const left = M + 42;
    const plotW = CONTENT_W - 42;
    const plotH = h - 26;
    const days = o.values.filter((v) => v !== null);
    if (!days.length) {
      this.y -= 16;
      return;
    }
    let min = Math.min(...days.map((v) => v.lo));
    let max = Math.max(...days.map((v) => v.hi));
    if (min > 0 && min < (max - min) * 0.5) min = 0; // keep zero on the axis when it's close
    if (min === max) {
      min -= 1;
      max += 1;
    }
    this.axis(left, top, plotW, plotH, max, o.fmt, o.unit, min);
    const Y = (v: number) => top - plotH + ((v - min) / (max - min)) * plotH;
    const slot = plotW / (o.values.length || 1);
    const bw = Math.max(1, Math.min(14, slot * 0.7));
    o.values.forEach((v, i) => {
      if (!v) return;
      const x = left + i * slot + (slot - bw) / 2;
      this.page.drawRectangle({ x, y: Y(v.lo), width: bw, height: Math.max(0.6, Y(v.hi) - Y(v.lo)), color: C.range });
      this.page.drawLine({ start: { x: x - 0.5, y: Y(v.avg) }, end: { x: x + bw + 0.5, y: Y(v.avg) }, thickness: 1.4, color: C.brand });
    });
    this.xLabels(o.xTicks((i) => left + i * slot + slot / 2, (l) => this.width(l, 6.5)), top - plotH, left, left + plotW);
    this.y = top - h - 4;
    this.page.drawRectangle({ x: M, y: this.y - 1, width: 8, height: 6, color: C.range });
    this.draw(o.legend.range, M + 12, this.y - 1, { size: 7 });
    const x2 = M + 24 + this.width(o.legend.range, 7);
    this.page.drawLine({ start: { x: x2, y: this.y + 2 }, end: { x: x2 + 8, y: this.y + 2 }, thickness: 1.4, color: C.brand });
    this.draw(o.legend.avg, x2 + 12, this.y - 1, { size: 7 });
    this.y -= 20;
  }

  // One or more lines over time (x = epoch ms).
  // The x axis spans the data (first to last point); xTicks places the time labels (src/reports/axis.ts).
  lineChart(o: {
    title: string;
    series: { name: string; points: { t: number; v: number }[] }[];
    unit: string;
    fmt: (n: number) => string;
    xTicks: (X: (t: number) => number, t0: number, t1: number, measure: (s: string) => number) => Tick[];
  }) {
    const h = 190;
    const legendRows = Math.ceil(o.series.length / 3);
    this.ensure(h + 34 + legendRows * 12);
    this.draw(o.title, M, this.y, { size: 10, bold: true });
    this.y -= 12;
    const top = this.y;
    const left = M + 42;
    const plotW = CONTENT_W - 42;
    const plotH = h - 26;
    const all = o.series.flatMap((s) => s.points);
    if (!all.length) {
      this.y -= 16;
      return;
    }
    let min = Math.min(...all.map((p) => p.v));
    let max = Math.max(...all.map((p) => p.v));
    if (min === max) {
      min -= 1;
      max += 1;
    }
    const t0 = Math.min(...all.map((p) => p.t));
    const t1 = Math.max(...all.map((p) => p.t)) || t0 + 1;
    this.axis(left, top, plotW, plotH, max, o.fmt, o.unit, min);
    const X = (t: number) => left + ((t - t0) / (t1 - t0 || 1)) * plotW;
    const Y = (v: number) => top - plotH + ((v - min) / (max - min)) * plotH;
    o.series.forEach((s, i) => {
      const pts = downsample(s.points, 400);
      const color = SERIES_COLORS[i % SERIES_COLORS.length]!;
      for (let k = 1; k < pts.length; k++) {
        this.page.drawLine({ start: { x: X(pts[k - 1]!.t), y: Y(pts[k - 1]!.v) }, end: { x: X(pts[k]!.t), y: Y(pts[k]!.v) }, thickness: 1, color });
      }
    });
    this.xLabels(o.xTicks(X, t0, t1, (l) => this.width(l, 6.5)), top - plotH, left, left + plotW);
    this.y = top - h - 4;
    o.series.forEach((s, i) => {
      const col = i % 3;
      if (col === 0 && i) this.y -= 12;
      const x = M + col * (CONTENT_W / 3);
      this.page.drawRectangle({ x, y: this.y - 1, width: 8, height: 6, color: SERIES_COLORS[i % SERIES_COLORS.length]! });
      this.draw(s.name, x + 12, this.y - 1, { size: 7, maxWidth: CONTENT_W / 3 - 16 });
    });
    this.y -= 20;
  }

  // Tick marks + labels under the plot, centered on each tick and kept inside [minX, maxX].
  private xLabels(ticks: Tick[], baseY: number, minX: number, maxX: number) {
    for (const tk of ticks) {
      const w = this.width(tk.label, 6.5);
      this.page.drawLine({ start: { x: tk.pos, y: baseY }, end: { x: tk.pos, y: baseY - 3 }, thickness: 0.5, color: C.muted });
      this.draw(tk.label, Math.max(minX - 6, Math.min(tk.pos - w / 2, maxX - w)), baseY - 11, { size: 6.5, color: C.muted });
    }
  }

  private axis(left: number, top: number, w: number, h: number, max: number, fmt: (n: number) => string, unit: string, min = 0) {
    for (let k = 0; k <= 4; k++) {
      const yy = top - h + (h * k) / 4;
      this.page.drawLine({ start: { x: left, y: yy }, end: { x: left + w, y: yy }, thickness: 0.4, color: C.line });
      const label = fmt(min + ((max - min) * k) / 4);
      this.draw(label, left - 4 - this.width(label, 6.5), yy - 2, { size: 6.5, color: C.muted });
    }
    if (unit) this.draw(unit, M, top + 2 - 10, { size: 6.5, color: C.muted });
  }

  async finish(): Promise<Uint8Array> {
    const pages = this.pdf.getPages();
    pages.forEach((p, i) => {
      p.drawLine({ start: { x: M, y: 34 }, end: { x: W - M, y: 34 }, thickness: 0.4, color: C.line });
      p.drawText(safe(this.footer.left), { x: M, y: 22, size: 7, font: this.font, color: C.muted });
      const right = safe(this.footer.page(i + 1, pages.length));
      p.drawText(right, { x: W - M - this.font.widthOfTextAtSize(right, 7), y: 22, size: 7, font: this.font, color: C.muted });
    });
    return this.pdf.save();
  }
}

// Vertical space each block takes (pt), for keepTogether: heading, boxes row, bar, range and line
// charts (a line chart's legend wraps every 3 series).
export const BLOCK_H = {
  heading: 30,
  boxes: 70,
  paragraph: 24,
  bar: 190,
  range: 206,
  line: (series: number) => 226 + Math.max(0, Math.ceil(series / 3) - 1) * 12,
};

// Keep the shape of a long series with at most `max` points (min/max per bucket).
export function downsample(points: { t: number; v: number }[], max: number) {
  if (points.length <= max) return points;
  const size = Math.ceil(points.length / (max / 2));
  const out: { t: number; v: number }[] = [];
  for (let i = 0; i < points.length; i += size) {
    const chunk = points.slice(i, i + size);
    let lo = chunk[0]!;
    let hi = chunk[0]!;
    for (const p of chunk) {
      if (p.v < lo.v) lo = p;
      if (p.v > hi.v) hi = p;
    }
    out.push(...(lo.t <= hi.t ? [lo, hi] : [hi, lo]));
  }
  return out;
}
