// D89: the API's window on the data lake -- an in-process DuckDB that reads the Iceberg tables through the
// Lakekeeper REST catalog (lake.catalogUrl / lake.warehouse) with a READ-ONLY storage key (lake.s3*). Used for
// history older than InfluxDB's raw window (lake.influxDays) and by the SQL endpoint (src/lake/sql.ts).
// One instance per replica, memory and threads capped so a heavy query can't starve the API; every query
// gets its own connection and a time limit. Every caller filters by org: the lake holds all orgs.
import { DuckDBInstance, type DuckDBConnection, type DuckDBValue } from "@duckdb/node-api";
import { onSettingsChange, setting } from "../settings/store";
import { counter } from "../lib/metrics";

export type LakeConfig = { catalogUrl: string; warehouse: string; endpoint: string; region: string; ssl: boolean; keyId: string; secret: string };

export function lakeConfig(): LakeConfig | null {
  const catalogUrl = setting("lake.catalogUrl");
  const endpoint = setting("lake.s3Endpoint");
  const keyId = setting("lake.s3KeyId");
  const secret = setting("lake.s3Secret");
  if (!catalogUrl || !endpoint || !keyId || !secret) return null;
  return {
    catalogUrl: catalogUrl.replace(/\/+$/, ""),
    warehouse: setting("lake.warehouse") || "zc8",
    endpoint: endpoint.replace(/^https?:\/\//, ""),
    region: setting("lake.s3Region") || "garage",
    ssl: setting("lake.s3UseSsl") === "true",
    keyId,
    secret,
  };
}

// Days InfluxDB keeps raw readings; older chunks come from the lake. 0 or no lake = InfluxDB only.
// D95: never past what the lake has -- the cutoff is also kept before the lake writer's last commit, so a
// writer that stopped (the lake falling behind) moves reads back to InfluxDB by itself instead of returning
// empty days. Callers send only whole days before the cutoff to the lake.
export function influxHorizonMs(now = Date.now()): number | null {
  const days = Number(setting("lake.influxDays") ?? "90");
  const cfg = lakeConfig();
  if (!(days > 0) || !cfg) return null;
  refreshFreshness(cfg, now);
  const fresh = freshness.committedMs;
  return fresh === null ? now - days * 86_400_000 : Math.min(now - days * 86_400_000, fresh);
}

// The newest lake commit by the writer (an Iceberg snapshot with zc8.source=data): the lake holds every reading
// received up to then. Read from the catalog (Lakekeeper REST) at most once a minute, in the background.
const freshness: { committedMs: number | null; checkedMs: number; busy: boolean } = { committedMs: null, checkedMs: 0, busy: false };
export const lakeFallbacks = counter("zc8_lake_fallback_total", "History days read from InfluxDB because the lake read failed, by path.");
export const lakeLag = counter("zc8_lake_horizon_held_total", "Reads whose InfluxDB/lake cutoff was held back because the lake writer is behind.");

function refreshFreshness(cfg: LakeConfig, now: number) {
  if (freshness.busy || now - freshness.checkedMs < 60_000) return;
  freshness.busy = true;
  freshness.checkedMs = now;
  void lastWriterCommitMs(cfg)
    .then((ms) => {
      freshness.committedMs = ms;
      const days = Number(setting("lake.influxDays") ?? "90");
      if (ms !== null && ms < now - days * 86_400_000) {
        lakeLag.inc({});
        console.warn(`[lake] the writer's last commit is ${new Date(ms).toISOString()}: older days are read from InfluxDB until it catches up`);
      }
    })
    .catch(() => {}) // catalog unreachable: lake reads fail and fall back per day (lakeOrInflux)
    .finally(() => (freshness.busy = false));
}

async function lastWriterCommitMs(cfg: LakeConfig): Promise<number | null> {
  const get = async (path: string) => {
    const r = await fetch(`${cfg.catalogUrl}${path}`, { signal: AbortSignal.timeout(5_000) });
    if (!r.ok) throw new Error(`catalog ${r.status}`);
    return r.json() as Promise<Record<string, unknown>>;
  };
  const conf = (await get(`/v1/config?warehouse=${encodeURIComponent(cfg.warehouse)}`)) as { defaults?: { prefix?: string }; overrides?: { prefix?: string } };
  const prefix = conf.overrides?.prefix ?? conf.defaults?.prefix;
  const t = (await get(`/v1/${prefix ? encodeURIComponent(prefix) + "/" : ""}namespaces/zc8/tables/readings`)) as {
    metadata?: { snapshots?: { "timestamp-ms": number; summary?: Record<string, string> }[] };
  };
  const writer = (t.metadata?.snapshots ?? []).filter((s) => s.summary?.["zc8.source"] === "data").map((s) => s["timestamp-ms"]);
  return writer.length ? Math.max(...writer) : null;
}

// D95: a history day the lake can't serve (catalog or storage down, a broken file) is read from InfluxDB
// instead, while InfluxDB still keeps it -- the reason its retention stays longer than lake.influxDays.
export async function lakeOrInflux<T>(path: string, lake: () => Promise<T>, influx: () => Promise<T>): Promise<T> {
  try {
    return await lake();
  } catch (err) {
    lakeFallbacks.inc({ path });
    console.warn(`[lake] ${path}: reading the day from InfluxDB instead: ${(err as Error).message}`);
    return influx();
  }
}

const q = (s: string) => `'${s.replaceAll("'", "''")}'`;

let instance: Promise<DuckDBInstance> | null = null;
onSettingsChange(() => {
  const old = instance;
  instance = null;
  void old?.then((i) => i.closeSync()).catch(() => {});
});

async function open(cfg: LakeConfig): Promise<DuckDBInstance> {
  const inst = await DuckDBInstance.create(":memory:", { memory_limit: process.env.LAKE_DUCKDB_MEMORY ?? "1GB", threads: process.env.LAKE_DUCKDB_THREADS ?? "2" });
  const con = await inst.connect();
  try {
    for (const s of ["INSTALL iceberg", "LOAD iceberg", "INSTALL httpfs", "LOAD httpfs"]) await con.run(s);
    await con.run(
      `CREATE OR REPLACE SECRET lake_s3 (TYPE s3, KEY_ID ${q(cfg.keyId)}, SECRET ${q(cfg.secret)}, ENDPOINT ${q(cfg.endpoint)}, URL_STYLE 'path', USE_SSL ${cfg.ssl}, REGION ${q(cfg.region)})`,
    );
    await con.run(`ATTACH ${q(cfg.warehouse)} AS lake (TYPE iceberg, ENDPOINT ${q(cfg.catalogUrl)}, AUTHORIZATION_TYPE 'none', ACCESS_DELEGATION_MODE 'none')`);
  } finally {
    con.closeSync();
  }
  return inst;
}

export function lakeInstance(): Promise<DuckDBInstance> {
  const cfg = lakeConfig();
  if (!cfg) return Promise.reject(new Error("the data lake isn't configured (Administration > Settings > Data lake)"));
  if (!instance) {
    instance = open(cfg);
    instance.catch(() => (instance = null));
  }
  return instance;
}

export type LakeRow = Record<string, unknown>;

// Run one query on its own connection, interrupted after timeoutMs. Values come back JSON-safe
// (BIGINT/HUGEINT as strings, timestamps as ISO strings).
export async function lakeQuery(sql: string, params?: Record<string, DuckDBValue>, timeoutMs = 60_000, setup?: (c: DuckDBConnection) => Promise<void>): Promise<LakeRow[]> {
  const inst = await lakeInstance();
  const con = await inst.connect();
  const timer = setTimeout(() => con.interrupt(), timeoutMs);
  try {
    if (setup) await setup(con);
    const reader = params ? await con.runAndReadAll(sql, params) : await con.runAndReadAll(sql);
    return reader.getRowObjectsJson() as LakeRow[];
  } catch (e) {
    if (/interrupt/i.test(String(e))) throw new Error(`lake query stopped after ${Math.round(timeoutMs / 1000)} s`);
    throw e;
  } finally {
    clearTimeout(timer);
    con.closeSync();
  }
}

// One query's result as file bytes (parquet | csv with header | json array) -- DuckDB writes it (COPY), we read it
// back. For day-sized pieces (exports of history older than InfluxDB's window); big results use src/lake/sql.ts.
export async function lakeFileBytes(sql: string, params: Record<string, DuckDBValue>, format: "parquet" | "csv" | "json", timeoutMs = 120_000): Promise<Uint8Array> {
  const inst = await lakeInstance();
  const con = await inst.connect();
  const out = `/tmp/zc8-lake-export-${Bun.randomUUIDv7()}.${format}`;
  const timer = setTimeout(() => con.interrupt(), timeoutMs);
  try {
    await con.run("SET TimeZone = 'UTC'");
    const opts = format === "parquet" ? "(FORMAT parquet, COMPRESSION zstd)" : format === "csv" ? "(FORMAT csv, HEADER)" : "(FORMAT json, ARRAY true)";
    // COPY takes no parameters: bind them into a prepared view of the query first
    const stmt = await con.prepare(`CREATE TEMP TABLE zc8_export AS ${sql}`);
    stmt.bind(params);
    await stmt.run();
    // no rows: no file (like InfluxDB's empty answer), so callers skip the day
    const n = await con.runAndReadAll("SELECT count(*)::INTEGER FROM zc8_export");
    if (Number(n.getRows()[0]![0]) === 0) return new Uint8Array(0);
    await con.run(`COPY zc8_export TO '${out}' ${opts}`);
    return new Uint8Array(await Bun.file(out).arrayBuffer());
  } finally {
    clearTimeout(timer);
    con.closeSync();
    void import("node:fs/promises").then((fs) => fs.rm(out, { force: true }));
  }
}
