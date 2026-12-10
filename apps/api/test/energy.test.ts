import { describe, expect, test } from "bun:test";
import { intervals, qualityTable } from "../src/energy/overview";

describe("energy center maths", () => {
  test("15-minute demand intervals average W into kW", () => {
    const t0 = Date.UTC(2026, 10, 14, 12, 0);
    const m = intervals([
      { t: t0, v: 10_000 },
      { t: t0 + 5 * 60_000, v: 20_000 },
      { t: t0 + 15 * 60_000, v: 30_000 },
    ]);
    expect(m.get(t0)).toBe(15);
    expect(m.get(t0 + 15 * 60_000)).toBe(30);
  });
  test("quality table sums powers, averages the rest, PF as magnitude", () => {
    const at = (v: number) => ({ v, t: 1 });
    const latest = new Map([
      ["a", new Map([["voltage_u1", at(220)], ["power_p_total", at(10_000)], ["power_factor", at(-0.9)]])],
      ["b", new Map([["voltage_u1", at(224)], ["power_p_total", at(5_000)], ["power_factor", at(0.96)]])],
    ]);
    const rows = Object.fromEntries(qualityTable(latest, ["a", "b"]).map((r) => [r.key, r]));
    expect(rows.voltage_ln!.l1).toBe(222);
    expect(rows.active!.total).toBe(15);
    expect(rows.pf!.total).toBeCloseTo(0.93);
    expect(rows.frequency).toBeUndefined();
  });
});
