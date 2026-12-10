// D58: a group alert rule over its members' values.
import { describe, expect, test } from "bun:test";
import { combineMembers } from "../src/alerts/evaluate";

describe("combineMembers", () => {
  const m = (label: string, value: number | null) => ({ label, value });
  test("fires when any member meets the condition; worst value among those that do", () => {
    const c = combineMembers([m("a", 10), m("b", 35), m("c", 31), m("d", null)], ">", 30);
    expect(c).toEqual({ value: 35, met: true, count: 2, detail: "b, c" });
  });
  test("below-threshold rules take the lowest value", () => {
    const c = combineMembers([m("a", 3.1), m("b", 2.2), m("c", 2.9)], "<", 3);
    expect(c.value).toBe(2.2);
    expect(c.count).toBe(2);
  });
  test("nobody meets it: not met, value = the worst of all", () => {
    const c = combineMembers([m("a", 10), m("b", 20)], ">", 30);
    expect(c).toEqual({ value: 20, met: false, count: 0, detail: "" });
  });
  test("no readings at all", () => {
    expect(combineMembers([m("a", null)], ">", 1)).toEqual({ value: null, met: false, count: 0, detail: "" });
  });
  test("long lists are cut at 10 names", () => {
    const c = combineMembers(Array.from({ length: 13 }, (_, i) => m(`d${i}`, 100)), ">=", 1);
    expect(c.detail.endsWith("+3")).toBe(true);
  });
});
