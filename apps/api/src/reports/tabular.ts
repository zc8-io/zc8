// Report data as tables (src/reports/templates/*Sheets): CSV (the first sheet) and XLSX (every sheet).
// The XLSX is written directly as SpreadsheetML zipped with fflate (already a dependency) -- no
// spreadsheet library. Text cells are always strings, so identifiers like DevEUIs ("3033313952308700",
// "303331395e30860f") are never turned into numbers; "datetime" cells are real Excel dates in the
// org's wall clock (src/reports/period.ts).
import { strToU8, zipSync } from "fflate";
import { toLocalMs } from "./period";

export type CellKind = "text" | "number" | "datetime";
export type SheetColumn = { title: string; kind?: CellKind; width?: number };
export type Cell = string | number | null | undefined;
export type Sheet = { name: string; columns: SheetColumn[]; rows: Cell[][] };

const pad = (n: number, w = 2) => String(n).padStart(w, "0");
// "YYYY-MM-DD HH:mm:ss" in the org's wall clock.
export function localStamp(t: number) {
  const d = new Date(toLocalMs(t));
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

// RFC 4180, UTF-8 with a BOM (so Excel reads accents), CRLF, "." decimals, every text field quoted.
export function toCsv(sheet: Sheet): Uint8Array {
  const q = (s: string) => `"${s.replace(/"/g, '""')}"`;
  const lines = [sheet.columns.map((c) => q(c.title)).join(",")];
  for (const row of sheet.rows) {
    lines.push(
      sheet.columns
        .map((c, i) => {
          const v = row[i];
          if (v === null || v === undefined || v === "") return "";
          if (c.kind === "datetime" && typeof v === "number") return localStamp(v);
          if (c.kind === "number" && typeof v === "number") return Number.isFinite(v) ? String(v) : "";
          return q(String(v));
        })
        .join(","),
    );
  }
  return strToU8(`﻿${lines.join("\r\n")}\r\n`);
}

const xml = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "");
const colName = (i: number) => {
  let s = "";
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
};
// Excel: 31 chars max, none of []:*?/\ , unique per workbook.
function sheetNames(sheets: Sheet[]) {
  const used = new Set<string>();
  return sheets.map((s, i) => {
    const base = (s.name.replace(/[[\]:*?/\\]/g, " ").trim() || `Sheet${i + 1}`).slice(0, 31);
    let name = base;
    for (let k = 2; used.has(name.toLowerCase()); k++) name = `${base.slice(0, 28)} ${k}`;
    used.add(name.toLowerCase());
    return name;
  });
}

// Styles: 0 default, 1 header (bold, shaded), 2 date-time, 3 number.
const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy-mm-dd hh:mm:ss"/></numFmts>
<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>
<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFE3EEEF"/><bgColor indexed="64"/></patternFill></fill></fills>
<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="4"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/><xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs>
<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`;

function sheetXml(sheet: Sheet) {
  const cols = sheet.columns
    .map((c, i) => {
      const w = c.width ?? (c.kind === "datetime" ? 20 : c.kind === "number" ? 14 : Math.min(48, Math.max(12, c.title.length + 2)));
      return `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`;
    })
    .join("");
  const str = (ref: string, s: string, style = 0) => `<c r="${ref}" t="inlineStr"${style ? ` s="${style}"` : ""}><is><t xml:space="preserve">${xml(s)}</t></is></c>`;
  const rows: string[] = [`<row r="1">${sheet.columns.map((c, i) => str(`${colName(i)}1`, c.title, 1)).join("")}</row>`];
  sheet.rows.forEach((row, r) => {
    const n = r + 2;
    const cells = sheet.columns.map((c, i) => {
      const v = row[i];
      const ref = `${colName(i)}${n}`;
      if (v === null || v === undefined || v === "") return "";
      if (c.kind === "datetime" && typeof v === "number") return `<c r="${ref}" s="2"><v>${toLocalMs(v) / 86_400_000 + 25_569}</v></c>`;
      if (c.kind === "number" && typeof v === "number") return Number.isFinite(v) ? `<c r="${ref}" s="3"><v>${v}</v></c>` : "";
      return str(ref, String(v));
    });
    rows.push(`<row r="${n}">${cells.join("")}</row>`);
  });
  const last = `${colName(Math.max(0, sheet.columns.length - 1))}${sheet.rows.length + 1}`;
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>
<cols>${cols}</cols><sheetData>${rows.join("")}</sheetData>${sheet.columns.length ? `<autoFilter ref="A1:${last}"/>` : ""}
</worksheet>`;
}

// Excel's row cap (1,048,576 incl. the header): a longer table continues on "name (2)", "name (3)"...
const XLSX_MAX_ROWS = 1_048_575;
export function toXlsx(input: Sheet[]): Uint8Array {
  const sheets = input.flatMap((s) =>
    s.rows.length <= XLSX_MAX_ROWS
      ? [s]
      : Array.from({ length: Math.ceil(s.rows.length / XLSX_MAX_ROWS) }, (_, i) => ({ ...s, name: i ? `${s.name.slice(0, 26)} (${i + 1})` : s.name, rows: s.rows.slice(i * XLSX_MAX_ROWS, (i + 1) * XLSX_MAX_ROWS) })),
  );
  const names = sheetNames(sheets);
  const files: Record<string, Uint8Array> = {
    "[Content_Types].xml": strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join("")}</Types>`),
    "_rels/.rels": strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`),
    "xl/workbook.xml": strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${names.map((n, i) => `<sheet name="${xml(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}</sheets></workbook>`),
    "xl/_rels/workbook.xml.rels": strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`),
    "xl/styles.xml": strToU8(STYLES),
  };
  sheets.forEach((s, i) => (files[`xl/worksheets/sheet${i + 1}.xml`] = strToU8(sheetXml(s))));
  return zipSync(files, { level: 6 });
}
