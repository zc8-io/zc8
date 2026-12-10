// Smart Buildings (D40) and white-label logos: the pure pieces -- metric rollups/bands shared with
// the web, and the image sniffing that guards logo/plan uploads.
import { describe, expect, test } from "bun:test";
import { BUILDING_METRICS, BUILDING_SENSOR_TYPES, band, deviceMetric, rollup } from "@zc8/types";
import { sniffImage } from "../src/routes/site";

const m = (k: string) => BUILDING_METRICS.find((x) => x.key === k)!;

describe("building metrics", () => {
  test("every metric's types are read", () => {
    for (const x of BUILDING_METRICS) for (const ty of x.types) expect(BUILDING_SENSOR_TYPES).toContain(ty);
  });
  test("device value: first matching type; occupancy = any of its flags", () => {
    expect(deviceMetric(m("temperature"), { air_temp: 22.5, air_rh: 40 })).toBe(22.5);
    expect(deviceMetric(m("temperature"), { air_rh: 40 })).toBeUndefined();
    expect(deviceMetric(m("occupied"), { region1_occupancy: 0, region2_occupancy: 1 })).toBe(1);
    expect(deviceMetric(m("occupied"), { pir_status: 0 })).toBe(0);
    expect(deviceMetric(m("occupied"), { air_temp: 20 })).toBeUndefined();
  });
  test("rollups", () => {
    expect(rollup("avg", [20, 22, 24])).toBe(22);
    expect(rollup("sum", [3, 4])).toBe(7);
    expect(rollup("max", [600, 1300, 800])).toBe(1300);
    expect(rollup("min", [80, 12])).toBe(12);
    expect(rollup("any", [0, 0, 1])).toBe(1);
    expect(rollup("any", [0, 0])).toBe(0);
    expect(rollup("avg", [])).toBeUndefined();
  });
  test("bands: comfort range both ways, CO2 upper only, people none", () => {
    expect(band(m("temperature"), 23)).toBe(0);
    expect(band(m("temperature"), 27)).toBe(1);
    expect(band(m("temperature"), 29)).toBe(2);
    expect(band(m("temperature"), 19)).toBe(1);
    expect(band(m("temperature"), 17)).toBe(2);
    expect(band(m("co2"), 700)).toBe(0);
    expect(band(m("co2"), 1000)).toBe(1);
    expect(band(m("co2"), 1500)).toBe(2);
    expect(band(m("people"), 50)).toBeNull();
  });
});

describe("image sniffing", () => {
  test("recognises real images, not their declared type", () => {
    expect(sniffImage(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]))).toBe("image/png");
    expect(sniffImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]))).toBe("image/jpeg");
    expect(sniffImage(Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBPVP8 ")]))).toBe("image/webp");
    expect(sniffImage(Buffer.from('<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg"></svg>'))).toBe("image/svg+xml");
    expect(sniffImage(Buffer.from("<svg viewBox='0 0 1 1'/>"))).toBe("image/svg+xml");
    expect(sniffImage(Buffer.from("%PDF-1.7 ..."))).toBeNull();
    expect(sniffImage(Buffer.from("<html><svg></svg></html>"))).toBeNull();
  });
});

// ------------------------------------------------------------------ D42: software search, managers, PC agent
import { normalize, rank, score } from "../src/buildings/search";
import { chain, manages } from "../src/buildings/access";
import { newPcToken, parsePcToken } from "../src/routes/buildings-rooms";

describe("software search", () => {
  const inv = ["MATLAB R2024a", "MATLAB Runtime", "Autodesk AutoCAD 2025", "Microsoft Visual Studio Code", "Microsoft Office 365 ProPlus", "Python 3.12.4 (64-bit)", "SolidWorks 2023 SP5", "LTspice XVII", "Arduino IDE 2.3.2"].map((name) => ({ name }));
  test("normalizes case, accents, marks and versions", () => {
    expect(normalize("Autodesk® AutoCAD™ 2025")).toBe("autodesk autocad 2025");
    expect(normalize("Python 3.12.4 (64-bit)")).toBe("python");
    expect(normalize("Simulação Elétrica v2.1")).toBe("simulacao eletrica");
  });
  test("finds by word, prefix, typo, initials and alias", () => {
    expect(rank("matlab", inv)[0]!.name).toBe("MATLAB R2024a");
    expect(rank("autoc", inv)[0]!.name).toBe("Autodesk AutoCAD 2025");
    expect(rank("matlb", inv).map((r) => r.name)).toContain("MATLAB R2024a");
    expect(rank("vsc", inv)[0]!.name).toBe("Microsoft Visual Studio Code");
    expect(rank("vscode", inv)[0]!.name).toBe("Microsoft Visual Studio Code");
    expect(rank("excel", inv).map((r) => r.name)).toEqual(["Microsoft Office 365 ProPlus"]);
    expect(rank("solid", inv)[0]!.name).toBe("SolidWorks 2023 SP5");
  });
  test("every word must match", () => {
    expect(score("matlab simulink", "MATLAB R2024a")).toBe(0);
    expect(rank("photoshop", inv)).toEqual([]);
  });
});

describe("building managers", () => {
  const parents = new Map<string, string | null>([["b1", null], ["f1", "b1"], ["r1", "f1"], ["b2", null], ["r2", "b2"]]);
  test("chain walks up to the building", () => {
    expect(chain(parents, "r1")).toEqual(["r1", "f1", "b1"]);
  });
  test("scope, role and org admins", () => {
    const maint = { orgAdmin: false, mgr: [{ role: "admin" as const, scopeId: null }] };
    const secH = { orgAdmin: false, mgr: [{ role: "bookings" as const, scopeId: "b1" }] };
    expect(manages(maint, chain(parents, "r2"), "admin")).toBe(true);
    expect(manages(maint, chain(parents, "r2"), "bookings")).toBe(true);
    expect(manages(secH, chain(parents, "r1"), "bookings")).toBe(true);
    expect(manages(secH, chain(parents, "r1"), "admin")).toBe(false);
    expect(manages(secH, chain(parents, "r2"), "bookings")).toBe(false);
    expect(manages({ orgAdmin: true, mgr: [] }, ["x"], "admin")).toBe(true);
    expect(manages({ orgAdmin: false, mgr: [] }, ["r1"], "bookings")).toBe(false);
  });
});

describe("PC agent token", () => {
  test("round-trips the computer id and hashes the secret", () => {
    const id = "01937a2b-1c3d-7e4f-8a9b-0c1d2e3f4a5b";
    const { token, hash } = newPcToken(id);
    const p = parsePcToken(token)!;
    expect(p.computerId).toBe(id);
    expect(p.secretHash).toBe(hash);
    expect(parsePcToken("zpc1_nope")).toBeNull();
    expect(parsePcToken(token.replace("zpc1_", "zmg1_"))).toBeNull();
  });
});
