import { describe, expect, test } from "bun:test";
import { usage } from "../src/reports/templates/meter-bill";
import { aggregate, compare, percentChange } from "../src/alerts/evaluate";
import { daysBetween, localDayKey, resolvePeriod } from "../src/reports/period";

const H = 3_600_000;
const T0 = Date.UTC(2026, 9, 1, 12); // 2026-10-01 09:00 local (UTC-3)

describe("meter usage", () => {
  test("sums increases and ignores counter resets", () => {
    const pts = [100, 110, 125, 5, 20].map((v, i) => ({ t: T0 + i * H, v }));
    expect(usage(pts).total).toBe(10 + 15 + 15);
  });
  test("attributes each increase to the local day of the later reading", () => {
    const pts = [{ t: T0, v: 0 }, { t: T0 + 14 * H, v: 4 }, { t: T0 + 15 * H, v: 9 }]; // +14h = 23:00 local, +15h = 00:00 next day
    const u = usage(pts);
    expect(u.byDay.get("2026-10-01")).toBe(4);
    expect(u.byDay.get("2026-10-02")).toBe(5);
  });
});

describe("alert maths", () => {
  const pts = [1, 5, 3].map((v, i) => ({ t: i, v }));
  test("aggregates", () => {
    expect(aggregate(pts, "last")).toBe(3);
    expect(aggregate(pts, "avg")).toBe(3);
    expect(aggregate(pts, "min")).toBe(1);
    expect(aggregate(pts, "max")).toBe(5);
    expect(aggregate(pts, "sum")).toBe(9);
    expect(aggregate(pts, "count")).toBe(3);
    expect(aggregate(pts, "delta")).toBe(4);
    expect(aggregate([], "avg")).toBeNull();
    expect(aggregate([], "count")).toBe(0);
  });
  test("compares", () => {
    expect(compare(5, ">", 4)).toBe(true);
    expect(compare(4, ">", 4)).toBe(false);
    expect(compare(4, ">=", 4)).toBe(true);
    expect(compare(3, "<", 4)).toBe(true);
    expect(compare(4, "!=", 4)).toBe(false);
  });
  test("percent change", () => {
    expect(percentChange(150, 100)).toBe(50);
    expect(percentChange(50, 100)).toBe(-50);
    expect(percentChange(5, 0)).toBeNull();
    expect(percentChange(5, null)).toBeNull();
  });
});

describe("report periods (UTC-3)", () => {
  const now = new Date(Date.UTC(2026, 10, 14, 15)); // 2026-11-14 12:00 local
  test("last month is the previous calendar month in local time", () => {
    const p = resolvePeriod("last_month", null, null, now);
    expect(p.start.toISOString()).toBe("2026-10-01T03:00:00.000Z");
    expect(p.end.toISOString()).toBe("2026-11-01T03:00:00.000Z");
    expect(daysBetween(p.start, p.end)).toHaveLength(31);
  });
  test("custom end date is inclusive and capped at now", () => {
    const p = resolvePeriod("custom", "2026-11-10", "2026-11-20", now);
    expect(p.start.toISOString()).toBe("2026-11-10T03:00:00.000Z");
    expect(p.end).toEqual(now);
    expect(() => resolvePeriod("custom", "2026-11-10", "2026-11-01", now)).toThrow();
  });
  test("custom ISO date-times are exact", () => {
    const p = resolvePeriod("custom", "2026-11-14T10:00:00Z", "2026-11-14T12:30:00-03:00", now);
    expect(p.start.toISOString()).toBe("2026-11-14T10:00:00.000Z");
    expect(p.end.toISOString()).toBe("2026-11-14T15:00:00.000Z"); // capped at now
    expect(() => resolvePeriod("custom", "2026-11-14T10:00:00", "2026-11-15", now)).toThrow();
  });
  test("local day keys", () => {
    expect(localDayKey(Date.UTC(2026, 10, 1, 2, 59))).toBe("2026-10-31");
    expect(localDayKey(Date.UTC(2026, 10, 1, 3, 0))).toBe("2026-11-01");
  });
});
