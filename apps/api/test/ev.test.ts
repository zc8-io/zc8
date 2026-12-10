// D60 smart charging: how the available power is shared among running sessions.
import { describe, expect, test } from "bun:test";
import { allocate, wattsToAmps } from "../src/ev/smart";

const s = (id: string, minute: number) => ({ id, startedAt: new Date(Date.UTC(2026, 10, 27, 10, minute)) });

describe("allocate", () => {
  test("equal shares, capped per session", () => {
    const m = allocate([s("a", 0), s("b", 1)], 30_000, 1_400, 11_000);
    expect(m.get("a")).toBe(11_000);
    expect(m.get("b")).toBe(11_000);
    expect(allocate([s("a", 0), s("b", 1)], 10_000, 1_400, 22_000).get("b")).toBe(5_000);
  });
  test("not enough for everyone: the oldest keep the minimum, the newest pause", () => {
    const m = allocate([s("new", 5), s("old", 0), s("mid", 2)], 3_000, 1_400, 22_000);
    expect(m.get("old")).toBe(1_500);
    expect(m.get("mid")).toBe(1_500);
    expect(m.get("new")).toBe(0);
  });
  test("nothing available pauses all; negative counts as nothing", () => {
    expect([...allocate([s("a", 0)], -500, 1_400, 22_000).values()]).toEqual([0]);
  });
});

test("watts to amps (3 x 230 V), floored to 0.1 A", () => {
  expect(wattsToAmps(11_000, 3, 230)).toBe(15.9);
  expect(wattsToAmps(7_400, 1, 230)).toBe(32.1);
  expect(wattsToAmps(0, 3, 230)).toBe(0);
});
