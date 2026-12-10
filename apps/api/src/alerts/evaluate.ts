// Pure rule maths: aggregate a window of readings, compare against the rule's threshold.
import type { AlertAggregate, AlertOperator } from "../db/alerts/schema";
import type { Point } from "../data/series";

export function aggregate(points: Point[], agg: AlertAggregate): number | null {
  if (!points.length) return agg === "count" ? 0 : null;
  const vs = points.map((p) => p.v);
  switch (agg) {
    case "last":
      return vs.at(-1)!;
    case "avg":
      return vs.reduce((a, b) => a + b, 0) / vs.length;
    case "min":
      return Math.min(...vs);
    case "max":
      return Math.max(...vs);
    case "sum":
      return vs.reduce((a, b) => a + b, 0);
    case "count":
      return vs.length;
    case "delta": {
      // Increase of a cumulative counter over the window (resets ignored, like the usage reports).
      let d = 0;
      for (let i = 1; i < vs.length; i++) if (vs[i]! > vs[i - 1]!) d += vs[i]! - vs[i - 1]!;
      return d;
    }
  }
}

export function compare(value: number, op: AlertOperator, threshold: number): boolean {
  switch (op) {
    case ">":
      return value > threshold;
    case ">=":
      return value >= threshold;
    case "<":
      return value < threshold;
    case "<=":
      return value <= threshold;
    case "==":
      return value === threshold;
    case "!=":
      return value !== threshold;
  }
}

// % change of `current` versus `previous` (null when there's no baseline to compare with).
export const percentChange = (current: number, previous: number | null) =>
  previous === null || previous === 0 ? null : ((current - previous) / Math.abs(previous)) * 100;

// A group rule (D58) over its members' values: met when any member meets the condition; the value
// shown is the worst one (highest for > / >=, lowest for < / <=), among the members that meet it if
// any; detail = those members' names (at most 10).
export function combineMembers(members: { label: string; value: number | null }[], op: AlertOperator, threshold: number) {
  const known = members.filter((m): m is { label: string; value: number } => m.value !== null);
  const hits = known.filter((m) => compare(m.value, op, threshold));
  const pool = hits.length ? hits : known;
  const worst = pool.length ? pool.reduce((w, m) => ((op === "<" || op === "<=" ? m.value < w.value : m.value > w.value) ? m : w)) : null;
  const names = hits.map((m) => m.label);
  return {
    value: worst?.value ?? null,
    met: hits.length > 0,
    count: hits.length,
    detail: names.slice(0, 10).join(", ") + (names.length > 10 ? ` +${names.length - 10}` : ""),
  };
}
