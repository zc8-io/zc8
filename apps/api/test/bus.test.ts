// The replica bus (src/lib/bus.ts, DECISIONS.md D48): NATS-style subject matching, and in-process
// delivery when NATS isn't configured (tests run without NATS_URL / NATS_API_CREDS).
import { describe, expect, test } from "bun:test";
import { busPublish, busSubscribe, matches } from "../src/lib/bus";

describe("replica bus", () => {
  test("wildcards match like NATS", () => {
    expect(matches("weblab.*.*", "weblab.r1.frame")).toBe(true);
    expect(matches("weblab.*.*", "weblab.r1")).toBe(false);
    expect(matches("weblab.*.*", "weblab.r1.frame.x")).toBe(false);
    expect(matches("weblab.>", "weblab.r1.frame.x")).toBe(true);
    expect(matches("weblab.>", "weblab")).toBe(false);
    expect(matches("media.sync", "media.sync")).toBe(true);
  });
  test("without NATS, subscribers in this process get every message, until they unsubscribe", () => {
    const got: [string, unknown][] = [];
    const off = busSubscribe("weblab.*.params", (s, d) => got.push([s, d]));
    busPublish("weblab.r1.params", { sp: 42 });
    busPublish("weblab.r1.state");
    off();
    busPublish("weblab.r1.params", { sp: 1 });
    expect(got).toEqual([["weblab.r1.params", { sp: 42 }]]);
  });
});
