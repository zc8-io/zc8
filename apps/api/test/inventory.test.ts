// Inventory (D39, renamed D81): scanning, numbering and the item state machine (src/routes/inventory.ts).
import { describe, expect, test } from "bun:test";
import { applyAction, formatCode, normEpc, parseScan } from "../src/routes/inventory";

const ID = "019a1b2c-3d4e-7f00-8a1b-2c3d4e5f6a7b";
const HEX = ID.replaceAll("-", "");
const ME = "019a0000-0000-7000-8000-000000000001";
const OTHER = "019a0000-0000-7000-8000-000000000002";
const base = { status: "in_stock" as const, locationId: null, holderUserId: null, holderName: null, dueAt: null, assetId: null };

describe("scan", () => {
  test("QR link, bare hex and dashed uuid name the item", () => {
    expect(parseScan(`https://zc8.example.com/w/${HEX}`)).toEqual({ id: ID });
    expect(parseScan(`https://iot.example.edu.br/w/${HEX.toUpperCase()}?x=1`)).toEqual({ id: ID });
    expect(parseScan(` ${HEX} `)).toEqual({ id: ID });
    expect(parseScan(ID.toUpperCase())).toEqual({ id: ID });
  });
  test("anything else is text (number / serial / EPC)", () => {
    expect(parseScan("IMT-000123")).toEqual({ text: "IMT-000123" });
    expect(parseScan("E280 6894 0000 5000 0A1B 2C3D")).toEqual({ text: "E280 6894 0000 5000 0A1B 2C3D" });
  });
  test("EPC normalization", () => {
    expect(normEpc("e2:80-68 94")).toBe("E2806894");
  });
  test("inventory numbers", () => {
    expect(formatCode("IMT-", 6, 123)).toBe("IMT-000123");
    expect(formatCode("", 3, 12345)).toBe("12345");
  });
});

describe("actions", () => {
  test("a member checks out to themselves only", () => {
    const r = applyAction(base, { kind: "check_out", holderUserId: OTHER }, ME, false);
    expect("patch" in r && r.patch.holderUserId).toBe(ME);
    expect("patch" in r && r.toStatus).toBe("in_use");
  });
  test("an editor lends to a name", () => {
    const r = applyAction(base, { kind: "check_out", holderName: "Fornecedor X", dueAt: "2026-12-01T00:00:00Z" }, ME, true);
    expect("patch" in r && r.patch.holderUserId).toBe(null);
    expect("patch" in r && r.patch.holderName).toBe("Fornecedor X");
  });
  test("can't check out what is already out", () => {
    const r = applyAction({ ...base, status: "in_use", holderUserId: OTHER }, { kind: "check_out" }, ME, true);
    expect("error" in r && r.status).toBe(409);
  });
  test("only the holder (or an editor) returns", () => {
    const out = { ...base, status: "in_use" as const, holderUserId: OTHER };
    expect("error" in applyAction(out, { kind: "return" }, ME, false)).toBe(true);
    const r = applyAction(out, { kind: "return", locationId: null }, OTHER, false);
    expect("patch" in r && r.patch).toMatchObject({ status: "in_stock", holderUserId: null, locationId: null });
  });
  test("editor-only actions", () => {
    for (const kind of ["install", "maintenance", "retire", "lost", "found"] as const) expect("error" in applyAction(base, { kind }, ME, false) && true).toBe(true);
  });
  test("install needs an asset, found needs lost", () => {
    expect("error" in applyAction(base, { kind: "install" }, ME, true)).toBe(true);
    expect("error" in applyAction(base, { kind: "found" }, ME, true)).toBe(true);
    const r = applyAction({ ...base, status: "lost" }, { kind: "found" }, ME, true);
    expect("patch" in r && r.toStatus).toBe("in_stock");
  });
  test("retired items don't move", () => {
    expect("error" in applyAction({ ...base, status: "retired" }, { kind: "move", locationId: ID }, ME, true)).toBe(true);
  });
});
