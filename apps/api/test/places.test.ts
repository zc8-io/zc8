// D93: where each place kind may sit; D94: place outlines (src/places/register.ts).
import { describe, expect, test } from "bun:test";
import { normalizeBoundary, placeParentProblem } from "../src/places/register";
import { inRing } from "../src/places/locate";

const place = (type: string) => ({ category: "place", type });
describe("place rules", () => {
  test("allowed", () => {
    expect(placeParentProblem("site", null)).toBeNull();
    expect(placeParentProblem("building", null)).toBeNull();
    expect(placeParentProblem("building", place("site"))).toBeNull();
    expect(placeParentProblem("floor", place("building"))).toBeNull();
    expect(placeParentProblem("room", place("floor"))).toBeNull();
    expect(placeParentProblem("area", place("site"))).toBeNull();
    expect(placeParentProblem("zone", place("area"))).toBeNull();
  });
  test("refused", () => {
    expect(placeParentProblem("floor", null)).toMatch(/must be inside/);
    expect(placeParentProblem("site", place("site"))).toMatch(/can't be inside/);
    expect(placeParentProblem("room", place("site"))).toMatch(/can't be inside/);
    expect(placeParentProblem("room", { category: "equipment", type: "tank" })).toMatch(/only be inside another place/);
  });
});

// D94: a site's, building's or area's outline -- a closed GeoJSON ring of [lng, lat].
describe("place outlines", () => {
  const field = [[-46.574, -23.648], [-46.573, -23.648], [-46.573, -23.647], [-46.574, -23.647]];
  test("closes an open ring and keeps a closed one", () => {
    const b = normalizeBoundary("area", { type: "Polygon", coordinates: [field] })!;
    expect(b.coordinates[0]).toHaveLength(5);
    expect(b.coordinates[0]![4]).toEqual(b.coordinates[0]![0]);
    expect(normalizeBoundary("site", b)!.coordinates[0]).toHaveLength(5);
    expect(normalizeBoundary("area", null)).toBeNull();
  });
  test("refused", () => {
    expect(() => normalizeBoundary("room", { type: "Polygon", coordinates: [field] })).toThrow(/outline/);
    expect(() => normalizeBoundary("area", { type: "Polygon", coordinates: [field.slice(0, 2)] })).toThrow(/3 to 500/);
    expect(() => normalizeBoundary("area", { type: "Polygon", coordinates: [[[200, 0], [0, 0], [0, 1]]] })).toThrow(/lng, lat/);
    expect(() => normalizeBoundary("area", { type: "Point", coordinates: [0, 0] })).toThrow(/Polygon/);
  });
});

describe("a GPS position inside an outline", () => {
  const ring: [number, number][] = [[-46.574, -23.648], [-46.573, -23.648], [-46.573, -23.647], [-46.574, -23.647], [-46.574, -23.648]];
  test("inside and outside", () => {
    expect(inRing(-46.5735, -23.6475, ring)).toBe(true);
    expect(inRing(-46.572, -23.6475, ring)).toBe(false);
    expect(inRing(-46.5735, -23.646, ring)).toBe(false);
  });
});
