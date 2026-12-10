// Irrigation app helpers (DECISIONS.md D51) and the agent presence rule (D50): pure parts only.
import { describe, expect, test } from "bun:test";
import { _test } from "../src/routes/irrigation";

const { inside, increase, hourly } = _test;
const H = 3_600_000;

describe("irrigation", () => {
  test("a point is inside a zone polygon", () => {
    const zone: [number, number][] = [
      [5, 5],
      [40, 5],
      [40, 73],
      [5, 73],
    ];
    expect(inside([22, 30], zone)).toBe(true);
    expect(inside([57.5, 30], zone)).toBe(false);
    expect(inside([2.5, 39], zone)).toBe(false);
  });
  test("hydrometer volume is the counter's increase, resets ignored", () => {
    const pts = [100, 110, 125, 3, 8].map((v, i) => ({ t: i * 60_000, v }));
    expect(increase(pts)).toBe(10 + 15 + 5);
    expect(increase([])).toBe(0);
  });
  test("hourly averages bucket on the hour", () => {
    const out = hourly([
      { t: 10 * H + 5 * 60_000, v: 30 },
      { t: 10 * H + 50 * 60_000, v: 32 },
      { t: 11 * H, v: 40 },
    ]);
    expect(out).toEqual([
      [10 * H, 31],
      [11 * H, 40],
    ]);
  });
});
