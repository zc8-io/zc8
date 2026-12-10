// Energy/Water Centers in parts (@zc8/types centers.ts, src/data/aggregates.ts).
import { describe, expect, test } from "bun:test";
import { addDays, composeEnergy, composeWater, dayRange, isDayKey, signature, type EnergyDay, type EnergyLive, type WaterLive } from "@zc8/types";
import { clipClosed, dayStartMs, increasesByDay } from "../src/data/aggregates";

const H = 3_600_000;

describe("day keys", () => {
  test("ranges and arithmetic cross month/year ends", () => {
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
    expect(dayRange("2026-10-30", "2026-11-02")).toEqual(["2026-10-30", "2026-10-31", "2026-11-01", "2026-11-02"]);
    expect(isDayKey("2026-02-30")).toBe(false);
    expect(isDayKey("2026-02-28")).toBe(true);
  });
  test("only closed days are served by /days", () => {
    expect(clipClosed("2026-11-01", "2026-11-30", "2026-11-19")).toEqual(["2026-11-01", "2026-11-18"]);
    expect(clipClosed("2026-11-19", "2026-11-19", "2026-11-19")).toBeNull();
  });
  test("signature is stable and sensitive", () => {
    expect(signature(["a", "b"])).toBe(signature(["a", "b"]));
    expect(signature(["a", "b"])).not.toBe(signature(["a", "c"]));
  });
});

describe("counter increases from hourly buckets (same rule as reports' usage())", () => {
  const d0 = dayStartMs("2026-11-10");
  test("steps count on the later hour's day; the reference hour isn't counted", () => {
    const days = increasesByDay(
      [
        { t: d0 - H, min: 90, max: 100 }, // reference (previous day)
        { t: d0, min: 101, max: 110 }, // 110 - 100
        { t: d0 + 5 * H, min: 112, max: 120 }, // gap: 120 - 110
        { t: d0 + 24 * H, min: 121, max: 125 }, // next day: 125 - 120
      ],
      d0,
    );
    expect(days.get("2026-11-10")).toBe(20);
    expect(days.get("2026-11-11")).toBe(5);
  });
  test("a counter reset counts only the increase after it", () => {
    const days = increasesByDay(
      [
        { t: d0, min: 500, max: 510 },
        { t: d0 + H, min: 0, max: 7 }, // reset inside the hour
      ],
      d0,
    );
    expect(days.get("2026-11-10")).toBe(10 + 7);
  });
});

const period = { today: "2026-11-03", monthStart: "2026-11-01", lastMonthStart: "2026-10-01", lastMonthEnd: "2026-10-31", elapsed: 0.1 };

describe("composeEnergy", () => {
  const live: EnergyLive = {
    settings: { contractedDemandKw: 100, tariff: 2, currency: "BRL", pfTarget: 0.92 },
    updatedAt: "x",
    sig: "s",
    period,
    meters: [],
    status: { online: true, lastReadingAt: null },
    now: { powerKw: 1, demandKw: 2, pf: 0.9 },
    today: { day: "2026-11-03", kwh: 5, maxKw: 40, sectors: { A: 5 } },
    demandToday: [],
    quality: [],
    alerts: [],
  };
  const days: EnergyDay[] = [
    { day: "2026-10-01", kwh: 7, maxKw: 10, sectors: { A: 7 } },
    { day: "2026-10-02", kwh: 3, maxKw: 10, sectors: { B: 3 } },
    { day: "2026-11-01", kwh: 10, maxKw: 50, sectors: { A: 4, B: 6 } },
    { day: "2026-11-02", kwh: 20, maxKw: 30, sectors: { B: 20 } },
  ];
  test("month to date, last month, peaks, sectors, cost", () => {
    const o = composeEnergy(live, days, { months: [{ month: "2026-10", kwh: 10 }] });
    expect(o.daily.map((d) => [d.day, d.kwh, d.prevKwh])).toEqual([
      ["2026-11-01", 10, 7],
      ["2026-11-02", 20, 3],
      ["2026-11-03", 5, 0],
    ]);
    expect(o.cost.monthKwh).toBe(35);
    expect(o.cost.prevMonthKwh).toBe(10);
    expect(o.cost.projectedKwh).toBe(350);
    expect(o.cost.monthCost).toBe(70);
    expect(o.demand.monthMaxKw).toBe(50);
    expect(o.sectors.map((s) => [s.name, s.kwh])).toEqual([
      ["B", 26],
      ["A", 9],
    ]);
    expect(o.now.todayKwh).toBe(5);
    expect(o.cost.months.map((m) => m.month)).toEqual(["2026-10", "2026-11"]);
  });
  test("without days yet, only the live numbers are real", () => {
    const o = composeEnergy(live, null, null);
    expect(o.cost.monthKwh).toBe(5);
    expect(o.demand.monthMaxKw).toBe(40);
  });
});

describe("composeWater", () => {
  test("per meter month to date and KPIs", () => {
    const live: WaterLive = {
      settings: { tariffM3: 10, currency: "BRL", defaultLitersPerPulse: 1, meters: {}, tanks: {} },
      updatedAt: "x",
      sig: "s",
      period,
      meters: [{ deviceId: "m1", label: "M1", sector: "A", litersPerPulse: 1, lastPulses: 1, lastReadingAt: null, online: false, flowM3h: 0.5 }],
      tanks: [],
      today: { day: "2026-11-03", m3: 1, sectors: { A: 1 }, meters: { m1: 1 } },
    };
    const o = composeWater(live, [
      { day: "2026-10-05", m3: 4, sectors: { A: 4 }, meters: { m1: 4 } },
      { day: "2026-11-01", m3: 2, sectors: { A: 2 }, meters: { m1: 2 } },
    ]);
    expect(o.kpis.monthM3).toBe(3);
    expect(o.kpis.prevMonthM3).toBe(4);
    expect(o.kpis.monthCost).toBe(30);
    expect(o.kpis.metersOffline).toBe(1);
    expect(o.meters[0]!.monthM3).toBe(3);
    expect(o.meters[0]!.todayM3).toBe(1);
    expect(o.byAsset).toEqual([{ name: "A", m3: 3, pct: 100 }]);
  });
});
