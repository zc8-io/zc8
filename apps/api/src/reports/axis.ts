// Time-axis ticks for the PDF charts (src/reports/pdf-doc.ts): the densest calendar-aligned
// spacing whose labels fit the plot without overlapping -- every day, odd days, 1/5/10/15/20/25,
// 1/10/20, 1/15, monthly, quarterly (hours for spans under 3 days). Days are the org's local days
// (src/reports/period.ts).
import type { ReportLocale } from "./i18n";
import { localMidnightUtc, localParts } from "./period";

export type Tick = { pos: number; label: string };
type Measure = (s: string) => number;
type Parts = { y: number; m: number; d: number; hh: number };
type Rule = { test: (p: Parts) => boolean; label: "day" | "month" | "hour" };

const pad = (n: number) => String(n).padStart(2, "0");
const GAP = 8; // pt between neighbouring labels

const fmt = (L: ReportLocale, p: Parts, kind: Rule["label"]): string => {
  if (kind === "hour") return p.hh === 0 ? fmt(L, p, "day") : `${pad(p.hh)}h`;
  if (kind === "month") {
    const name = new Date(Date.UTC(p.y, p.m, 15)).toLocaleDateString(L, { month: "short", timeZone: "UTC" }).replace(".", "");
    return L === "pt-BR" ? `${name}/${String(p.y).slice(2)}` : `${name} ’${String(p.y).slice(2)}`;
  }
  return L === "pt-BR" ? `${pad(p.d)}/${pad(p.m + 1)}` : `${p.m + 1}/${p.d}`;
};

const DAY_RULES: Rule[] = [
  { test: () => true, label: "day" },
  { test: (p) => p.d % 2 === 1 && p.d !== 31, label: "day" },
  { test: (p) => p.d === 1 || (p.d % 5 === 0 && p.d <= 25), label: "day" },
  { test: (p) => p.d === 1 || p.d === 10 || p.d === 20, label: "day" },
  { test: (p) => p.d === 1 || p.d === 15, label: "day" },
  { test: (p) => p.d === 1, label: "month" },
  { test: (p) => p.d === 1 && p.m % 3 === 0, label: "month" },
];
const HOUR_RULES: Rule[] = [1, 2, 3, 6, 12].map((h) => ({ test: (p: Parts) => p.hh % h === 0, label: "hour" as const }));

// First rule (densest) with >= 2 non-overlapping labels; else the sparsest that still shows any.
function choose(cands: { pos: number; p: Parts }[], rules: Rule[], L: ReportLocale, measure: Measure): Tick[] {
  let fallback: Tick[] = [];
  for (const r of rules) {
    const ticks = cands.filter((c) => r.test(c.p)).map((c) => ({ pos: c.pos, label: fmt(L, c.p, r.label) }));
    if (!ticks.length) continue;
    const fits = ticks.every((t, i) => !i || t.pos - ticks[i - 1]!.pos >= (measure(t.label) + measure(ticks[i - 1]!.label)) / 2 + GAP);
    if (fits && ticks.length >= Math.min(2, cands.length)) return ticks;
    if (fits || !fallback.length) fallback = fits ? ticks : ticks.slice(0, 1);
  }
  return fallback;
}

// Bar chart with one bar per local day key ("YYYY-MM-DD"); pos(i) = the bar's center.
export const dayBarTicks = (days: string[], L: ReportLocale) => (pos: (i: number) => number, measure: Measure) =>
  choose(
    days.map((k, i) => ({ pos: pos(i), p: { y: Number(k.slice(0, 4)), m: Number(k.slice(5, 7)) - 1, d: Number(k.slice(8, 10)), hh: 0 } })),
    DAY_RULES,
    L,
    measure,
  );

// Line chart over [t0, t1] (epoch ms); X(t) = x position.
export const timeTicks = (L: ReportLocale) => (X: (t: number) => number, t0: number, t1: number, measure: Measure) => {
  const hourly = t1 - t0 < 3 * 86_400_000;
  const step = hourly ? 3_600_000 : 86_400_000;
  const s = localParts(t0);
  let t = localMidnightUtc(s.y, s.m, s.d).getTime();
  const cands: { pos: number; p: Parts }[] = [];
  for (; t <= t1; t += step) if (t >= t0) cands.push({ pos: X(t), p: localParts(t) });
  return choose(cands, hourly ? HOUR_RULES : DAY_RULES, L, measure);
};
