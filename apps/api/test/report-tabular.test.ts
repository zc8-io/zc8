// Report spreadsheets (src/reports/tabular.ts) and the accumulated-consumption rule (meter-bill.ts).
import { describe, expect, test } from "bun:test";
import { strFromU8, unzipSync } from "fflate";
import { toCsv, toXlsx, type Sheet } from "../src/reports/tabular";
import { accumulate } from "../src/reports/templates/meter-bill";

// All digits / digits with one "e": Excel would read both as numbers if they weren't text cells.
const sheet: Sheet = {
  name: "Leituras: [teste]",
  columns: [{ title: "Horário", kind: "datetime" }, { title: "DevEUI / ID" }, { title: "Valor", kind: "number" }],
  rows: [
    [Date.UTC(2026, 6, 24, 3, 0, 0), "3033313952308700", 1.5],
    [Date.UTC(2026, 6, 24, 3, 1, 0), "303331395e30860", null],
    [Date.UTC(2026, 6, 24, 3, 2, 0), 'a "quoted", text', 2],
  ],
};

describe("toCsv", () => {
  test("BOM, quoted text, local wall-clock times, empty nulls", () => {
    const bytes = toCsv(sheet);
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]); // UTF-8 BOM
    const lines = strFromU8(bytes).replace(/^\uFEFF/, "").trimEnd().split("\r\n");
    expect(lines[0]).toBe('"Horário","DevEUI / ID","Valor"');
    expect(lines[1]).toBe('2026-07-24 00:00:00,"3033313952308700",1.5'); // REPORTS_UTC_OFFSET_MINUTES default -180
    expect(lines[2]).toBe('2026-07-24 00:01:00,"303331395e30860",');
    expect(lines[3]).toBe('2026-07-24 00:02:00,"a ""quoted"", text",2');
  });
});

describe("toXlsx", () => {
  test("identifiers stay text cells, times are dates, sheet names are sanitized", () => {
    const files = unzipSync(toXlsx([sheet, { ...sheet, name: "Leituras: [teste]" }]));
    const wb = strFromU8(files["xl/workbook.xml"]!);
    expect(wb).toContain('name="Leituras   teste"');
    expect(wb).toContain('name="Leituras   teste 2"');
    const ws = strFromU8(files["xl/worksheets/sheet1.xml"]!);
    expect(ws).toContain('<c r="B2" t="inlineStr"><is><t xml:space="preserve">3033313952308700</t></is></c>');
    expect(ws).toContain('<c r="B3" t="inlineStr"><is><t xml:space="preserve">303331395e30860</t></is></c>');
    expect(ws).toMatch(/<c r="A2" s="2"><v>46227(\.0+)?<\/v><\/c>/); // 2026-07-24 00:00 local
    expect(ws).not.toContain('r="C3"'); // null -> no cell
  });
});

describe("accumulate", () => {
  test("running total of increases; counter resets add nothing", () => {
    const pts = [10, 12, 15, 2, 4].map((v, i) => ({ t: i, v }));
    expect(accumulate(pts).map((p) => p.v)).toEqual([0, 2, 5, 5, 7]);
  });
});
