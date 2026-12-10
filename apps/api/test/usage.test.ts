// D91: what is billed beyond a plan's allowance.
import { describe, expect, test } from "bun:test";
import { billableUnits } from "../src/billing/stripe-usage";
import { overageCents } from "../src/billing/usage";

describe("pay as you go", () => {
  test("billable units: MB for bytes, minutes for video, nothing within the allowance", () => {
    expect(billableUnits("lake.scan_bytes", 5e9, 2e9)).toBe(3000);
    expect(billableUnits("lake.scan_bytes", 1e9, 2e9)).toBe(0);
    expect(billableUnits("video.minutes", 130, 100)).toBe(30);
    expect(billableUnits("video.minutes", 130, undefined)).toBe(0); // unlimited
  });
  test("overage in cents: per GB / per minute beyond the allowance", () => {
    expect(overageCents("lake.scan_bytes", 12e9, 10e9, 50)).toBe(100);
    expect(overageCents("video.minutes", 70, 60, 20)).toBe(200);
    expect(overageCents("video.minutes", 70, undefined, 20)).toBe(0);
    expect(overageCents("video.minutes", 70, 60, undefined)).toBe(0);
  });
});
