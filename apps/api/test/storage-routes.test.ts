import { describe, expect, test } from "bun:test";
import { segmentsOf } from "../src/influx/homes";
import type { StorageRoute } from "../src/db/transport/schema";

const d = (s: string) => new Date(`2026-${s}T00:00:00Z`);
const r = (o: Partial<StorageRoute>): StorageRoute =>
  ({ id: crypto.randomUUID(), organization_id: "org", team_id: null, data_class: "iot", service_id: null, valid_from: d("01-01"), note: null, created_by: null, created_at: d("01-01"), ...o }) as StorageRoute;

describe("storage routes (D79 step 4)", () => {
  const rows = [
    r({ service_id: null, valid_from: new Date(0) }), // legacy: the install default since forever
    r({ service_id: "A", valid_from: d("06-01") }), // org moves iot to A on June 1
    r({ team_id: "T", service_id: "B", valid_from: d("08-01") }), // team T moves to B on Aug 1
    r({ data_class: "testbench", service_id: "C", valid_from: new Date(0) }),
  ];
  test("a range spanning a move is split, each part read from its own home", () => {
    expect(segmentsOf(rows, null, "iot", d("05-01"), d("07-01"))).toEqual([
      { serviceId: null, from: d("05-01"), to: d("06-01") },
      { serviceId: "A", from: d("06-01"), to: d("07-01") },
    ]);
  });
  test("a team's own route wins from its date; before it, the org's", () => {
    expect(segmentsOf(rows, "T", "iot", d("05-01"), d("09-01")).map((s) => s.serviceId)).toEqual([null, "A", "B"]);
    expect(segmentsOf(rows, "U", "iot", d("07-01"), d("09-01")).map((s) => s.serviceId)).toEqual(["A"]);
  });
  test("classes are independent; no route = undefined", () => {
    expect(segmentsOf(rows, null, "testbench", d("05-01"), d("09-01")).map((s) => s.serviceId)).toEqual(["C"]);
    expect(segmentsOf(rows, null, "vehicle", d("05-01"), d("09-01")).map((s) => s.serviceId)).toEqual([undefined]);
  });
});
