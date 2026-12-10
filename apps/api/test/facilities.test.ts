// Facilities (D44): the request / work-order state machine (src/facilities/workflow.ts).
import { describe, expect, test } from "bun:test";
import { DEFAULT_SLA, formatCode, pinColor, requestAction, rollup, slaTargets, workOrderAction } from "../src/facilities/workflow";

const H = 3_600_000;
const NOW = Date.UTC(2026, 10, 19, 12);
const team = { requester: false, manager: true };
const reporter = { requester: true, manager: false };
const other = { requester: false, manager: false };
const open = (status: "new" | "assigned" | "in_progress" | "on_hold" = "new", live = 0, unfinished = 0) => ({ status, resolvedAt: null, liveWorkOrders: live, unfinishedWorkOrders: unfinished });

describe("map pins", () => {
  test("red while waiting, yellow while worked on", () => {
    expect(pinColor({ status: "new", resolvedAt: null }, 72, NOW)).toBe("red");
    expect(pinColor({ status: "assigned", resolvedAt: null }, 72, NOW)).toBe("red");
    expect(pinColor({ status: "in_progress", resolvedAt: null }, 72, NOW)).toBe("yellow");
    expect(pinColor({ status: "on_hold", resolvedAt: null }, 72, NOW)).toBe("yellow");
  });
  test("green for the configured hours after it was resolved, then gone", () => {
    expect(pinColor({ status: "resolved", resolvedAt: new Date(NOW - 71 * H) }, 72, NOW)).toBe("green");
    expect(pinColor({ status: "closed", resolvedAt: new Date(NOW - 71 * H) }, 72, NOW)).toBe("green");
    expect(pinColor({ status: "resolved", resolvedAt: new Date(NOW - 73 * H) }, 72, NOW)).toBeNull();
    expect(pinColor({ status: "resolved", resolvedAt: new Date(NOW - 1 * H) }, 0, NOW)).toBeNull();
    expect(pinColor({ status: "cancelled", resolvedAt: null }, 72, NOW)).toBeNull();
  });
});

describe("rollup from work orders", () => {
  test("follows the most advanced live work order", () => {
    expect(rollup("new", ["open"])).toBe("assigned");
    expect(rollup("assigned", ["assigned", "in_progress"])).toBe("in_progress");
    expect(rollup("in_progress", ["on_hold", "done"])).toBe("on_hold");
    expect(rollup("in_progress", ["done", "done", "cancelled"])).toBe("resolved");
  });
  test("no live work order: waits again; closed/cancelled never move", () => {
    expect(rollup("assigned", ["cancelled"])).toBe("new");
    expect(rollup("resolved", [])).toBe("resolved");
    expect(rollup("closed", ["in_progress"])).toBe("closed");
    expect(rollup("cancelled", ["open"])).toBe("cancelled");
  });
  test("a reopened request with old finished work goes back to work with the new order", () => {
    expect(rollup("new", ["done", "assigned"])).toBe("assigned");
  });
});

describe("request actions", () => {
  test("the requester cancels only before work is planned", () => {
    expect(requestAction(open("new"), "cancel", reporter)).toEqual({ to: "cancelled" });
    expect("error" in requestAction(open("assigned", 1, 1), "cancel", reporter)).toBe(true);
    expect(requestAction(open("assigned", 1, 1), "cancel", team)).toEqual({ to: "cancelled" });
    expect("error" in requestAction(open("new"), "cancel", other)).toBe(true);
  });
  test("resolve needs the team, finished work and a note when there was none", () => {
    expect("error" in requestAction(open("in_progress", 1, 1), "resolve", team, { note: "x" })).toBe(true);
    expect("error" in requestAction(open("new"), "resolve", team)).toBe(true);
    expect(requestAction(open("new"), "resolve", team, { note: "reset the breaker" })).toEqual({ to: "resolved" });
    expect("error" in requestAction(open("new"), "resolve", reporter, { note: "fixed" })).toBe(true);
  });
  test("duplicates name the original", () => {
    expect("error" in requestAction(open(), "duplicate", team)).toBe(true);
    expect(requestAction(open(), "duplicate", team, { duplicateOf: "x" })).toEqual({ to: "cancelled" });
  });
  test("the requester confirms (rating 1-5) or reopens within 14 days", () => {
    const resolved = { status: "resolved" as const, resolvedAt: new Date(NOW - 2 * 24 * H), liveWorkOrders: 1, unfinishedWorkOrders: 0 };
    expect(requestAction(resolved, "confirm", reporter, { rating: 5 })).toEqual({ to: "closed" });
    expect("error" in requestAction(resolved, "confirm", reporter, { rating: 6 })).toBe(true);
    expect("error" in requestAction(resolved, "confirm", team)).toBe(true);
    expect(requestAction(resolved, "reopen", reporter, { note: "still dripping" }, NOW)).toEqual({ to: "new" });
    expect("error" in requestAction(resolved, "reopen", reporter, {}, NOW)).toBe(true);
    const old = { ...resolved, status: "closed" as const, resolvedAt: new Date(NOW - 20 * 24 * H) };
    expect("error" in requestAction(old, "reopen", reporter, { note: "again" }, NOW)).toBe(true);
    expect(requestAction(old, "reopen", team, { note: "again" }, NOW)).toEqual({ to: "new" });
  });
  test("comments need text and don't change the state", () => {
    expect(requestAction(open("on_hold", 1, 1), "comment", other, { note: "still leaking" })).toEqual({ to: "on_hold" });
    expect("error" in requestAction(open(), "comment", other, { note: "  " })).toBe(true);
  });
});

describe("work-order actions", () => {
  const tech = { manager: false, technician: true, assignee: false };
  const mine = { manager: false, technician: true, assignee: true };
  test("a technician takes or starts an unassigned order", () => {
    expect(workOrderAction({ status: "open", assigneeId: null }, "claim", tech)).toEqual({ to: "assigned", claim: true });
    expect(workOrderAction({ status: "open", assigneeId: null }, "start", tech)).toEqual({ to: "in_progress", claim: true });
    expect("error" in workOrderAction({ status: "assigned", assigneeId: "u2" }, "start", tech)).toBe(true);
    expect("error" in workOrderAction({ status: "open", assigneeId: null }, "claim", { manager: false, technician: false, assignee: false })).toBe(true);
  });
  test("hold needs a reason, complete needs what was done", () => {
    expect("error" in workOrderAction({ status: "in_progress", assigneeId: "me" }, "hold", mine)).toBe(true);
    expect(workOrderAction({ status: "in_progress", assigneeId: "me" }, "hold", mine, { note: "waiting for a valve" })).toEqual({ to: "on_hold" });
    expect(workOrderAction({ status: "on_hold", assigneeId: "me" }, "resume", mine)).toEqual({ to: "in_progress" });
    expect("error" in workOrderAction({ status: "in_progress", assigneeId: "me" }, "complete", mine)).toBe(true);
    expect(workOrderAction({ status: "in_progress", assigneeId: "me" }, "complete", mine, { resolution: "replaced the valve", laborMinutes: 45 })).toEqual({ to: "done" });
    expect("error" in workOrderAction({ status: "in_progress", assigneeId: "me" }, "complete", mine, { resolution: "x", laborMinutes: -1 })).toBe(true);
  });
  test("finished orders don't move; only the team cancels", () => {
    expect("error" in workOrderAction({ status: "done", assigneeId: "me" }, "start", mine)).toBe(true);
    expect("error" in workOrderAction({ status: "assigned", assigneeId: "me" }, "cancel", mine)).toBe(true);
    expect(workOrderAction({ status: "assigned", assigneeId: "me" }, "cancel", { manager: true, technician: true, assignee: false })).toEqual({ to: "cancelled" });
  });
});

test("SLA targets and numbering", () => {
  const c = new Date(NOW);
  expect(slaTargets(c, "urgent", null)).toEqual({ respondBy: new Date(NOW + DEFAULT_SLA.urgent.respond * H), resolveBy: new Date(NOW + DEFAULT_SLA.urgent.resolve * H) });
  expect(slaTargets(c, "low", { low: { respond: 2, resolve: 10 } }).resolveBy).toEqual(new Date(NOW + 10 * H));
  expect(formatCode("SR-", 42)).toBe("SR-000042");
});
