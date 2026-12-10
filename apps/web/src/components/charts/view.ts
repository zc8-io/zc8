// The x window every analysis chart shares (components/charts/SignalChart.tsx, ChartGroup.tsx).
export type View = [number, number];

// Keep a view inside the data and at least `minSpan` wide (default: 1/20000 of the data, i.e.
// zoomable down to single samples of a long series).
export const clampView = (v: View, full: View, minSpan?: number): View => {
  const fullSpan = full[1] - full[0] || 1;
  const min = Math.min(fullSpan, minSpan ?? fullSpan / 20000);
  let [a, b] = v;
  if (b - a < min) {
    const c = (a + b) / 2;
    a = c - min / 2;
    b = c + min / 2;
  }
  if (b - a >= fullSpan) return full;
  if (a < full[0]) [a, b] = [full[0], full[0] + (b - a)];
  if (b > full[1]) [a, b] = [full[1] - (b - a), full[1]];
  return [a, b];
};

export const sameView = (a: View | null, b: View | null) => a === b || (!!a && !!b && a[0] === b[0] && a[1] === b[1]);

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const STEPS = [MIN, 5 * MIN, 15 * MIN, 30 * MIN, HOUR, 3 * HOUR, 6 * HOUR, 12 * HOUR, DAY, 2 * DAY, 7 * DAY, 14 * DAY, 30 * DAY];

// Ticks on round local times (whole minutes, hours, days -- in the browser's time zone).
export function timeTicks(a: number, b: number, n: number): { ticks: number[]; step: number } {
  const span = b - a || 1;
  const step = STEPS.find((s) => span / s <= n) ?? STEPS.at(-1)!;
  const off = new Date(a).getTimezoneOffset() * MIN;
  const ticks: number[] = [];
  for (let v = Math.ceil((a - off) / step) * step + off; v <= b && ticks.length < 200; v += step) ticks.push(v);
  return { ticks, step };
}
