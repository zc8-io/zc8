// Daily rollups (src/data/rollups.ts, DECISIONS.md D46): the stored 15-minute profile and the
// "did a recompute really change this day" rule.
import { describe, expect, test } from "bun:test";
import { dayStartMs } from "../src/data/aggregates";
import { decodeQ15, encodeQ15, sameDelta, sameQ15, slotsOf } from "../src/data/rollups";

const M15 = 900_000;

describe("q15 profiles", () => {
  test("a local day has 96 slots; encoding round-trips and keeps gaps", () => {
    const day = "2026-11-10";
    expect(slotsOf(day)).toBe(96);
    const start = dayStartMs(day);
    const values = new Map([
      [start, 1500],
      [start + 10 * M15, 2750.5],
      [start + 95 * M15, 42],
    ]);
    const buf = encodeQ15(day, values);
    expect(buf.byteLength).toBe(384);
    expect([...decodeQ15(day, buf)]).toEqual([...values]);
  });
  test("values outside the day are ignored; empty input decodes to nothing", () => {
    const day = "2026-11-10";
    const buf = encodeQ15(day, new Map([[dayStartMs(day) - M15, 9], [dayStartMs(day) + 96 * M15, 9]]));
    expect(decodeQ15(day, buf).size).toBe(0);
    expect(decodeQ15(day, null).size).toBe(0);
  });
});

describe("revisions", () => {
  test("float noise is not a change; a real difference is", () => {
    expect(sameDelta(123.456789, 123.456789 + 1e-9)).toBe(true);
    expect(sameDelta(123.4, 124.4)).toBe(false);
    expect(sameDelta(null, null)).toBe(true);
    expect(sameDelta(null, 0)).toBe(false);
    const day = "2026-11-10";
    const s = dayStartMs(day);
    const a = encodeQ15(day, new Map([[s, 1000]]));
    expect(sameQ15(a, encodeQ15(day, new Map([[s, 1000.00001]])))).toBe(true);
    expect(sameQ15(a, encodeQ15(day, new Map([[s, 1100]])))).toBe(false);
    expect(sameQ15(a, encodeQ15(day, new Map([[s, 1000], [s + M15, 5]])))).toBe(false);
  });
});

describe("NATS: LAST entries and late readings", async () => {
  const { fromState } = await import("../src/live/last");
  const { lateMark } = await import("../src/rollups/late");
  test("LAST state -> latest values, each type with its own time", () => {
    const state = {
      timestamp: "2026-11-19T12:05:00Z",
      records: [
        { sensor_type: "power_p_total", value_float: 1500 },
        { sensor_type: "energy_a_plus", value_int: 42 },
        { sensor_type: "voltage_u1", value_float: 220 },
      ],
      times: { power_p_total: "2026-11-19T12:00:00Z" },
    };
    const m = fromState(state, new Set(["power_p_total", "energy_a_plus"]));
    expect(m.size).toBe(2);
    expect(m.get("power_p_total")).toEqual({ v: 1500, t: Date.parse("2026-11-19T12:00:00Z") });
    expect(m.get("energy_a_plus")).toEqual({ v: 42, t: Date.parse("2026-11-19T12:05:00Z") });
  });
  test("a reading on a closed local day marks that meter-day; today's doesn't", () => {
    const org = "0192f0e3a1b27c3d8e9f0a1b2c3d4e5f";
    const device = "0192f0e3a1b27c3d8e9f0a1b2c3d4e60";
    // 01:00 UTC on the 19th is still the 18th in São Paulo (UTC-3).
    expect(lateMark({ org, device, timestamp: "2026-11-19T01:00:00Z" }, "2026-11-19")).toEqual({
      orgId: "0192f0e3-a1b2-7c3d-8e9f-0a1b2c3d4e5f",
      deviceId: "0192f0e3-a1b2-7c3d-8e9f-0a1b2c3d4e60",
      day: "2026-11-18",
    });
    expect(lateMark({ org, device, timestamp: "2026-11-19T15:00:00Z" }, "2026-11-19")).toBeNull();
    expect(lateMark({ org: "nope", device, timestamp: "2026-11-01T15:00:00Z" }, "2026-11-19")).toBeNull();
  });
});
