// PDF chart time axes (src/reports/axis.ts): densest calendar-aligned spacing whose labels fit.
import { describe, expect, test } from "bun:test";
import { dayBarTicks, timeTicks } from "../src/reports/axis";

const measure = (s: string) => s.length * 3.6; // ~Helvetica 6.5pt
const daysFrom = (start: string, n: number) => Array.from({ length: n }, (_, i) => new Date(Date.parse(`${start}T12:00:00Z`) + i * 86_400_000).toISOString().slice(0, 10));
const bars = (days: string[], width: number) => dayBarTicks(days, "pt-BR")((i) => ((i + 0.5) / days.length) * width, measure).map((t) => t.label);

describe("day ticks", () => {
  test("a week on a wide axis labels every day", () => {
    expect(bars(daysFrom("2026-11-09", 8), 470)).toEqual(["09/11", "10/11", "11/11", "12/11", "13/11", "14/11", "15/11", "16/11"]);
  });
  test("a month alternates days", () => {
    expect(bars(daysFrom("2026-10-17", 31), 470).slice(0, 3)).toEqual(["17/10", "19/10", "21/10"]);
  });
  test("four months step to 1/10/20", () => {
    expect(bars(daysFrom("2026-08-12", 97), 470)).toEqual(["20/08", "01/09", "10/09", "20/09", "01/10", "10/10", "20/10", "01/11", "10/11"]);
  });
  test("a year goes monthly", () => {
    const l = bars(daysFrom("2026-01-01", 365), 470);
    expect(l[0]).toBe("jan/26");
    expect(l.length).toBe(12);
  });
});

describe("time ticks", () => {
  test("under 3 days uses hours (local midnight shows the date)", () => {
    const t0 = Date.parse("2026-11-15T03:00:00Z"); // 00:00 local (UTC-3)
    const t1 = t0 + 86_400_000;
    const l = timeTicks("pt-BR")((t) => ((t - t0) / (t1 - t0)) * 470, t0, t1, measure).map((t) => t.label);
    expect(l[0]).toBe("15/11");
    expect(l).toContain("12h");
  });
});
