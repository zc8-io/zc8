import type { Trace } from "./SignalChart";
import type { View } from "./view";

// The x extent of some traces (bars widened by half a bar on each side).
export function extentOf(traces: Trace[], fallback: View = [0, 1]): View {
  let a = Infinity;
  let b = -Infinity;
  for (const tr of traces) {
    if (!tr.x.length) continue;
    const w = tr.kind === "bars" ? (tr.width ?? 0) / 2 : 0;
    a = Math.min(a, tr.x[0]! - w);
    b = Math.max(b, tr.x[tr.x.length - 1]! + w);
  }
  if (!Number.isFinite(a)) return fallback;
  return a === b ? [a - 1, b + 1] : [a, b];
}

// Rows -> typed arrays for a trace (null / undefined -> NaN = a gap).
export function column<T>(rows: T[], get: (r: T) => number | null | undefined): Float64Array {
  return Float64Array.from(rows, (r) => {
    const v = get(r);
    return v === null || v === undefined ? NaN : v;
  });
}
