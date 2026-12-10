// InfluxDB 3 Core HTTP API, the parts zc8 manages databases with (D79 step 1). Every call has a timeout
// and returns InfluxDB's own error text, trimmed -- never the token.
//
//   GET    /ping                                   product and version (also checks the URL)
//   POST   /api/v3/query_sql  db=_internal          SELECT * FROM system.databases -> names + retention
//   POST   /api/v3/query_sql  db=<name>             tables of one database (information_schema)
//   POST   /api/v3/configure/database {db, retention_period?}
//   DELETE /api/v3/configure/database?db=<name>     soft delete; the server purges it later (72 h default)

const TIMEOUT_MS = 8_000;

export type InfluxTarget = { url: string; token: string | null };
export type InfluxDb = { name: string; retentionNs: number | null; deleted: boolean };

export class InfluxError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
  ) {
    super(message);
  }
}

// http(s)://host[:port], no path, query or credentials.
export function normalizeUrl(raw: string): string | null {
  try {
    const u = new URL(raw.trim());
    if ((u.protocol !== "http:" && u.protocol !== "https:") || u.username || u.password || u.search || u.hash) return null;
    if (u.pathname !== "/" && u.pathname !== "") return null;
    return `${u.protocol}//${u.host}`;
  } catch {
    return null;
  }
}

async function call(t: InfluxTarget, method: string, path: string, body?: unknown): Promise<Response> {
  const headers: Record<string, string> = {};
  if (t.token) headers.Authorization = `Bearer ${t.token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  let res: Response;
  try {
    res = await fetch(t.url + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (err) {
    const e = err as Error;
    throw new InfluxError(e.name === "TimeoutError" ? `no answer from ${t.url} in ${TIMEOUT_MS / 1000} s` : `can't reach ${t.url}: ${e.message}`, null);
  }
  if (!res.ok) {
    let text = (await res.text().catch(() => "")).replace(/\s+/g, " ").trim();
    try {
      text = (JSON.parse(text) as { error?: string }).error ?? text; // {"error":"..."} -> the message
    } catch {
      /* plain text */
    }
    text = text.slice(0, 300);
    const why = res.status === 401 || res.status === 403 ? "the token was refused" : text || res.statusText;
    throw new InfluxError(`InfluxDB ${res.status}: ${why}`, res.status);
  }
  return res;
}

// Product and version; throws when the URL or token is wrong (the database list needs the token).
export async function ping(t: InfluxTarget): Promise<{ product: string; version: string }> {
  const res = await call(t, "GET", "/ping");
  const j = (await res.json().catch(() => ({}))) as { product_name?: string; version?: string };
  const product = j.product_name ?? res.headers.get("x-influxdb-build") ?? "InfluxDB";
  const version = j.version ?? res.headers.get("x-influxdb-version") ?? "?";
  await listDatabases(t); // proves the token (/ping is open on some setups)
  return { product, version };
}

async function sql<T>(t: InfluxTarget, db: string, q: string): Promise<T[]> {
  const res = await call(t, "POST", "/api/v3/query_sql", { db, q, format: "json" });
  const text = await res.text();
  return text.trim() ? (JSON.parse(text) as T[]) : [];
}

// Every database with its retention (system.databases, read through the built-in _internal database).
export async function listDatabases(t: InfluxTarget): Promise<InfluxDb[]> {
  const rows = await sql<{ database_name: string; retention_period_ns?: number | null; deleted?: boolean }>(t, "_internal", "SELECT * FROM system.databases");
  return rows
    .map((r) => ({ name: r.database_name, retentionNs: r.retention_period_ns ?? null, deleted: !!r.deleted }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export async function listTables(t: InfluxTarget, db: string): Promise<string[]> {
  const rows = await sql<{ table_name: string }>(t, db, "SELECT table_name FROM information_schema.tables WHERE table_schema = 'iox' ORDER BY table_name");
  return rows.map((r) => r.table_name);
}

export async function createDatabase(t: InfluxTarget, name: string, retention: string | null): Promise<void> {
  await call(t, "POST", "/api/v3/configure/database", retention ? { db: name, retention_period: retention } : { db: name });
}

export async function deleteDatabase(t: InfluxTarget, name: string): Promise<void> {
  await call(t, "DELETE", `/api/v3/configure/database?db=${encodeURIComponent(name)}`);
}

// 604800000000000 -> "7d"; null -> null (keep forever).
export function retentionLabel(ns: number | null): string | null {
  if (!ns) return null;
  const h = ns / 3.6e12;
  return h % 24 === 0 ? `${h / 24}d` : `${Math.round(h)}h`;
}
