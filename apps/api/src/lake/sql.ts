// D90: SQL over the lake for one org -- the Data analysis app and API keys with the `lake` scope.
// Isolation: the query runs on its own DuckDB connection where readings, devices, ... are TEMP views already
// filtered to the org, and it must be ONE SELECT whose syntax tree (DuckDB's own parser, json_serialize_sql)
// names only those views or its own CTEs: no catalog/schema prefixes, no table functions (read_parquet, glob,
// query, ...), no settings or system functions. Limits: a time limit and a row cap (larger results: format
// arrow/parquet downloads, D90); bytes scanned are measured (DuckDB's profile) and reported for metering (D91).
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import type { DuckDBConnection } from "@duckdb/node-api";
import { lakeInstance, type LakeRow } from "./duck";

// The views a query may name, and what each is (shown in the Data analysis app and the docs).
export const LAKE_VIEWS: Record<string, { org: boolean; about: string }> = {
  readings: { org: true, about: "every reading: device_id, sensor_type, time (UTC), value_float | value_int | value_bool, team, asset_id, sensor_id, data_class, retention_class, device_model, provider, dev_eui, event_id" },
  devices: { org: true, about: "the org's devices: id, device_model, kind, data_class, team, asset_id, serial_number, dev_eui, gateway_id, enabled, created_at" },
  installations: { org: true, about: "where each device was installed and when: device_id, asset_id, asset_name, installed_at, removed_at, note" },
  assets: { org: true, about: "places (category place: site, building, floor, room, zone, area) and equipment (category equipment): id, name, type, category, mobile, parent_asset_id, ancestors (path from the root), team, coords" },
  placements: { org: true, about: "where each equipment asset stood, and when: asset_id, place_id, place_name, placed_at, removed_at" },
  teams: { org: true, about: "the org's teams: id, name" },
  organizations: { org: true, about: "the org itself: id, slug, name" },
  device_models: { org: false, about: "the device catalog: code, name, vendor, device_type, kind, data_class" },
  sensor_types: { org: false, about: "every sensor type with its SI unit: code, unit, kind, value_type, personal, unit_verified, description" },
};

const DENY_FUNCTIONS = /^(current_setting|getenv|duckdb_.*|pragma_.*|read_.*|glob|sniff_csv|query|query_table|iceberg_.*|parquet_.*|load|install|which_secret|current_database|current_schema.*|enable_.*|disable_.*)$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export class LakeSqlError extends Error {
  constructor(message: string, public status = 400) {
    super(message);
  }
}

type Node = Record<string, unknown>;

// Walks DuckDB's serialized syntax tree; returns the first reason the query isn't allowed, or null.
export function checkTree(tree: Node): string | null {
  if (tree.error) return String(tree.error_message ?? "the query doesn't parse");
  const statements = tree.statements as Node[] | undefined;
  if (!statements || statements.length !== 1) return "send exactly one SELECT statement";
  const ctes = new Set<string>();
  const collectCtes = (n: unknown) => {
    if (!n || typeof n !== "object") return;
    if (Array.isArray(n)) return n.forEach(collectCtes);
    const o = n as Node;
    const map = (o.cte_map as { map?: { key: string }[] } | undefined)?.map;
    if (Array.isArray(map)) for (const e of map) ctes.add(String(e.key).toLowerCase());
    for (const v of Object.values(o)) collectCtes(v);
  };
  collectCtes(statements[0]);
  let problem: string | null = null;
  const walk = (n: unknown) => {
    if (problem || !n || typeof n !== "object") return;
    if (Array.isArray(n)) return n.forEach(walk);
    const o = n as Node;
    if (o.type === "BASE_TABLE") {
      const name = String(o.table_name ?? "").toLowerCase();
      if (o.catalog_name || o.schema_name) problem = `name tables without a catalog or schema (${[o.catalog_name, o.schema_name, o.table_name].filter(Boolean).join(".")})`;
      else if (!(name in LAKE_VIEWS) && !ctes.has(name)) problem = `unknown table "${name}" (available: ${Object.keys(LAKE_VIEWS).join(", ")})`;
    } else if (o.type === "TABLE_FUNCTION") {
      problem = "table functions (read_parquet, glob, ...) aren't available: query the views";
    } else if (o.class === "FUNCTION" && DENY_FUNCTIONS.test(String(o.function_name ?? ""))) {
      problem = `function ${String(o.function_name)} isn't available`;
    }
    for (const v of Object.values(o)) walk(v);
  };
  walk(statements[0]);
  return problem;
}

async function views(con: DuckDBConnection, org: string) {
  if (!UUID.test(org)) throw new LakeSqlError("bad org id", 500);
  await con.run("SET TimeZone = 'UTC'");
  for (const [name, v] of Object.entries(LAKE_VIEWS)) {
    // org is a validated UUID: safe to inline (views can't take parameters)
    await con.run(`CREATE OR REPLACE TEMP VIEW ${name} AS SELECT * EXCLUDE (org) FROM lake.zc8.${name}${v.org ? ` WHERE org = '${org}'` : ""}`);
  }
}

// Validate, create the org's views, and turn profiling on; returns the statement to run (the wrapped SELECT).
async function prepare(con: DuckDBConnection, org: string, sql: string, maxRows: number, prof: string): Promise<string> {
  const text = sql.trim().replace(/;+\s*$/, "");
  if (!text) throw new LakeSqlError("empty query");
  if (text.length > 20_000) throw new LakeSqlError("query too long (20,000 characters at most)");
  // validate exactly what will run (the wrapped statement), so no comment or parenthesis trick changes it afterwards
  const wrapped = `SELECT * FROM (${text}) AS q LIMIT ${maxRows + 1}`;
  const parsed = await con.runAndReadAll("SELECT json_serialize_sql($q::VARCHAR) AS t", { q: wrapped });
  const problem = checkTree(JSON.parse(String(parsed.getRows()[0]![0])) as Node);
  if (problem) throw new LakeSqlError(problem);
  await views(con, org);
  await con.run("SET enable_profiling = 'json'");
  await con.run(`SET profiling_output = '${prof}'`);
  await con.run(`SET custom_profiling_settings = '{"TOTAL_BYTES_READ": "true", "CUMULATIVE_ROWS_SCANNED": "true"}'`);
  return wrapped;
}

async function readProfile(prof: string): Promise<{ bytesScanned: number; rowsScanned: number }> {
  try {
    const p = JSON.parse(await Bun.file(prof).text()) as { total_bytes_read?: number; cumulative_rows_scanned?: number };
    return { bytesScanned: Number(p.total_bytes_read ?? 0), rowsScanned: Number(p.cumulative_rows_scanned ?? 0) };
  } catch {
    return { bytesScanned: 0, rowsScanned: 0 };
  }
}

function failure(e: unknown, timeoutMs: number): LakeSqlError {
  if (e instanceof LakeSqlError) return e;
  const msg = String((e as Error).message ?? e);
  if (/interrupt/i.test(msg)) return new LakeSqlError(`the query ran longer than ${Math.round(timeoutMs / 1000)} s: narrow it (a time range, fewer devices) or download Parquet`, 408);
  return new LakeSqlError(msg.replace(/lake\.zc8\./g, "").slice(0, 600));
}

// The file stays on disk until the caller has sent it: stream() reads it and removes it when done.
export type LakeFileResult = { size: number; stream: () => ReadableStream<Uint8Array>; bytesScanned: number; rowsScanned: number; ms: number };

// The whole result as a file (csv | parquet), up to maxRows rows.
export async function runOrgSqlFile(org: string, sql: string, format: "csv" | "parquet", opts: { maxRows?: number; timeoutMs?: number } = {}): Promise<LakeFileResult> {
  const maxRows = opts.maxRows ?? 5_000_000;
  const timeoutMs = opts.timeoutMs ?? 120_000;
  const inst = await lakeInstance();
  const con = await inst.connect();
  const id = randomUUID();
  const prof = `/tmp/zc8-lake-${id}.json`;
  const out = `/tmp/zc8-lake-${id}.${format}`;
  const timer = setTimeout(() => con.interrupt(), timeoutMs);
  const t0 = performance.now();
  let keep = false;
  try {
    const wrapped = await prepare(con, org, sql, maxRows, prof);
    await con.run(`COPY (${wrapped}) TO '${out}' ${format === "parquet" ? "(FORMAT parquet, COMPRESSION zstd)" : "(FORMAT csv, HEADER)"}`);
    const p = await readProfile(prof);
    const file = Bun.file(out);
    const size = file.size;
    keep = true;
    const cleanup = setTimeout(() => void rm(out, { force: true }), 30 * 60_000); // never sent: gone in 30 min
    const stream = () =>
      file.stream().pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          flush: () => {
            clearTimeout(cleanup);
            void rm(out, { force: true });
          },
        }),
      );
    return { size, stream, ...p, ms: Math.round(performance.now() - t0) };
  } catch (e) {
    throw failure(e, timeoutMs);
  } finally {
    clearTimeout(timer);
    con.closeSync();
    void rm(prof, { force: true });
    if (!keep) void rm(out, { force: true });
  }
}

export type LakeSqlResult = { columns: string[]; rows: LakeRow[]; truncated: boolean; bytesScanned: number; rowsScanned: number; ms: number };

export async function runOrgSql(org: string, sql: string, opts: { maxRows?: number; timeoutMs?: number } = {}): Promise<LakeSqlResult> {
  const maxRows = opts.maxRows ?? 10_000;
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const inst = await lakeInstance();
  const con = await inst.connect();
  const prof = `/tmp/zc8-lake-${randomUUID()}.json`;
  const timer = setTimeout(() => con.interrupt(), timeoutMs);
  const t0 = performance.now();
  try {
    const wrapped = await prepare(con, org, sql, maxRows, prof);
    const reader = await con.runAndReadAll(wrapped);
    const columns = reader.columnNames();
    const rows = reader.getRowObjectsJson() as LakeRow[];
    await con.run("SET enable_profiling = 'no_output'");
    const p = await readProfile(prof);
    return { columns, rows: rows.slice(0, maxRows), truncated: rows.length > maxRows, ...p, ms: Math.round(performance.now() - t0) };
  } catch (e) {
    throw failure(e, timeoutMs);
  } finally {
    clearTimeout(timer);
    con.closeSync();
    void rm(prof, { force: true });
  }
}

// Each view's columns (DESCRIBE), for the schema browser; cached per replica for 10 minutes.
let schemaCache: { at: number; views: { name: string; about: string; columns: { name: string; type: string }[] }[] } | null = null;
export async function lakeSchema() {
  if (schemaCache && Date.now() - schemaCache.at < 600_000) return schemaCache.views;
  const inst = await lakeInstance();
  const con = await inst.connect();
  try {
    const views = [];
    for (const [name, v] of Object.entries(LAKE_VIEWS)) {
      const r = await con.runAndReadAll(`DESCRIBE SELECT * EXCLUDE (org) FROM lake.zc8.${name}`);
      views.push({ name, about: v.about, columns: (r.getRowObjectsJson() as { column_name: string; column_type: string }[]).map((c) => ({ name: c.column_name, type: c.column_type })) });
    }
    schemaCache = { at: Date.now(), views };
    return views;
  } finally {
    con.closeSync();
  }
}
