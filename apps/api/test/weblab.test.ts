// WebLab (DECISIONS.md D36): parameter validation (the server's only gate on what reaches a rig) and
// the tank simulator's controller -- the reference behavior the ESP32 firmware will reproduce.
import { describe, expect, test } from "bun:test";
import { KINDS, validateChange } from "../src/weblab/kinds";
import { makePlant } from "../src/weblab/sim";

describe("validateChange (tank)", () => {
  test("accepts known parameters inside their limits", () => {
    expect(validateChange("tank", { sp: 150, mode: "pid", drain: true })).toEqual({ ok: { sp: 150, mode: "pid", drain: true } });
  });
  test("refuses unknown keys, out-of-range numbers, wrong types and empty changes", () => {
    expect(validateChange("tank", { pump: 100 })).toEqual({ error: 'unknown parameter "pump"' });
    expect(validateChange("tank", { sp: 999 })).toEqual({ error: "sp must be between 0 and 290" });
    expect(validateChange("tank", { sp: "100" })).toEqual({ error: "sp must be a number" });
    expect(validateChange("tank", { mode: "auto" })).toEqual({ error: "mode must be one of manual, onoff, pid" });
    expect(validateChange("tank", {})).toEqual({ error: "nothing to change" });
  });
  test("defaults and the safe state are valid themselves", () => {
    expect("ok" in validateChange("tank", KINDS.tank.defaults)).toBe(true);
    expect(validateChange("tank", KINDS.tank.safe)).toEqual({ ok: { mode: "manual", manual: 0, drain: false } });
  });
});

const run = (params: Record<string, unknown>, seconds: number) => {
  const plant = makePlant("tank");
  let v: Record<string, number> = {};
  const levels: number[] = [];
  for (let t = 0; t < seconds; t += 0.05) {
    v = plant.step(0.05, params);
    levels.push(v.level!);
  }
  return { v, levels };
};

describe("tank simulator", () => {
  test("PID settles on the setpoint without a big overshoot", () => {
    const { v, levels } = run({ ...KINDS.tank.defaults, sp: 150 }, 600);
    expect(Math.abs(v.level! - 150)).toBeLessThan(5);
    expect(Math.max(...levels)).toBeLessThan(150 * 1.25);
  });
  test("on/off keeps the level inside a band around the setpoint", () => {
    const { levels } = run({ ...KINDS.tank.defaults, mode: "onoff", sp: 120, hyst: 4 }, 600);
    const tail = levels.slice(-2000);
    expect(Math.min(...tail)).toBeGreaterThan(100);
    expect(Math.max(...tail)).toBeLessThan(140);
  });
  test("the safe state (pump off) drains the upper tank", () => {
    const { v } = run({ ...KINDS.tank.defaults, ...KINDS.tank.safe }, 600);
    expect(v.pump).toBe(0);
    expect(v.level!).toBeLessThan(5);
  });
});

describe("stepper simulator", () => {
  const go = (params: Record<string, unknown>, seconds: number) => {
    const plant = makePlant("stepper");
    let v: Record<string, number> = {};
    for (let t = 0; t < seconds; t += 0.05) v = plant.step(0.05, params);
    return v;
  };
  test("position mode settles on the target the short way round", () => {
    const v = go({ ...KINDS.stepper.defaults, target: 270 }, 10);
    expect(Math.abs(v.angle! - 270)).toBeLessThan(1);
    expect(Math.abs(v.speed!)).toBeLessThan(0.5);
  });
  test("speed mode runs at the set rpm, ccw negative; no target reported", () => {
    const v = go({ ...KINDS.stepper.defaults, mode: "speed", rpm: 40, dir: "ccw" }, 5);
    expect(v.speed).toBeCloseTo(-40, 0);
    expect(Number.isFinite(v.target)).toBe(false);
  });
  test("safe state (driver off) stops the rotor and its current", () => {
    const v = go({ ...KINDS.stepper.defaults, mode: "speed", ...KINDS.stepper.safe }, 10);
    expect(Math.abs(v.speed!)).toBeLessThan(0.01);
    expect(v.current).toBe(0);
  });
  test("micro must be one of the listed microstep values", () => {
    expect(validateChange("stepper", { micro: "3" })).toEqual({ error: "micro must be one of 1, 2, 4, 8, 16, 32" });
  });
});

describe("thermal simulator", () => {
  test("PID brings the chamber to the setpoint", () => {
    const plant = makePlant("thermal");
    let v: Record<string, number> = {};
    for (let t = 0; t < 3600; t += 0.1) v = plant.step(0.1, { ...KINDS.thermal.defaults, sp: 45 });
    expect(Math.abs(v.temp! - 45)).toBeLessThan(1.5);
    expect(v.heater!).toBeGreaterThan(0);
  });
  test("safe state cools down with the heater off", () => {
    const plant = makePlant("thermal");
    let v: Record<string, number> = {};
    for (let t = 0; t < 1800; t += 0.1) v = plant.step(0.1, { ...KINDS.thermal.defaults, sp: 60 });
    const hot = v.temp!;
    for (let t = 0; t < 1800; t += 0.1) v = plant.step(0.1, { ...KINDS.thermal.defaults, ...KINDS.thermal.safe });
    expect(v.heater).toBe(0);
    expect(v.temp!).toBeLessThan(hot - 10);
  });
});
