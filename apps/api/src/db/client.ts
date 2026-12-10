// Bun's native SQL client (zero extra runtime dependency beyond drizzle-orm itself) — drizzle-kit
// (the CLI, used only for generating/applying migrations) needs its own separate driver, see
// drizzle.config.ts, but the running application only ever goes through this.
//
// Tenant isolation (apps/docs/src/content/docs/engineering/decisions.md D7, scripts/apply-rls.ts):
//   db       -- request-scoped. Every HTTP request runs inside requestScope() (src/index.ts). Once
//               the request's org is known (the access guard, the org-admin gate, a display or
//               share token), bindTenant(orgId) reserves one connection for the rest of the
//               request, switches it to the zc8_tenant role with app.org = that org, and `db`
//               resolves to it -- Postgres RLS then hides every other org's rows even from a query
//               that forgot its organization_id filter. Before binding (or outside a request:
//               scripts, startup) `db` is the owner pool.
//   ownerDb  -- always the owner pool, which RLS doesn't apply to. Only for deliberate cross-org
//               reads: Better Auth, the access guard's membership context, the platform console.
import { AsyncLocalStorage } from "node:async_hooks";
import { SQL } from "bun";
import { drizzle } from "drizzle-orm/bun-sql";
import * as schema from "./schema";

if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL is required — see .env.example (the registry Postgres connection).");
}

// A bound request holds one connection for its duration, so leave headroom over Bun's default 10.
// prepare: false -- Bun 1.3.14 mixes up prepared-statement row metadata when several different
// queries are pipelined on one reserved connection (a bound request's Promise.all): a text column
// came back parsed as another query's jsonb ("JSON Parse error: Unexpected identifier"). 40
// failures in 5 runs of the admin-devices query set with it on, 0 in 15 runs with it off.
// Reproduces only in the running server (not in isolated scripts/tests): with it on, every
// GET /api/orgs/{org}/admin/devices returned 500. Re-check that before turning it back on after a
// Bun upgrade.
const pool = new SQL(process.env.DATABASE_URL, { max: Number(process.env.DATABASE_POOL_MAX ?? 20), prepare: false });

export const ownerDb = drizzle({ client: pool, schema });

// A dedicated owner connection held outside any request (src/jobs/leader.ts's advisory lock).
export const reserveOwnerConnection = () => pool.reserve();
type Db = typeof ownerDb;

type Scope = { orgId?: string; conn?: Awaited<ReturnType<SQL["reserve"]>>; db?: Db };
const scope = new AsyncLocalStorage<Scope>();

export const db: Db = new Proxy(ownerDb, {
  get(_target, prop) {
    const target = scope.getStore()?.db ?? ownerDb;
    const value = Reflect.get(target, prop, target);
    return typeof value === "function" ? value.bind(target) : value;
  },
});

export const TENANT_ROLE = "zc8_tenant";
// Off only in development without the role (src/db/rls-check.ts); production refuses to start.
let bindingEnabled = true;
export const setTenantBinding = (on: boolean) => {
  bindingEnabled = on;
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Pin the rest of this request to one org. Idempotent for the same org; a second, different org
// in one request is a bug (it would mean data from two tenants flowing through one response).
export async function bindTenant(orgId: string): Promise<void> {
  const s = scope.getStore();
  if (!s || !bindingEnabled) return; // not an HTTP request (a script reusing route helpers): owner pool
  if (s.orgId === orgId) return;
  if (s.orgId) throw new Error(`request already bound to org ${s.orgId}, refusing ${orgId}`);
  if (!UUID.test(orgId)) throw new Error("bindTenant: org id must be a uuid");
  const conn = await pool.reserve();
  try {
    await conn.unsafe(`set role ${TENANT_ROLE}`);
    await conn`select set_config('app.org', ${orgId}, false)`;
  } catch (err) {
    await conn.close().catch(() => {});
    throw err;
  }
  s.orgId = orgId;
  s.conn = conn;
  s.db = drizzle({ client: withManualTransactions(conn) as unknown as SQL, schema });
}

export const boundTenant = () => scope.getStore()?.orgId;

type Reserved = Awaited<ReturnType<SQL["reserve"]>>;

// Transactions on the bound connection, done by hand: Bun 1.3.14's ReservedSQL.begin() leaves the
// callback's rejection unhandled when a statement inside fails -- the caller still gets an error,
// but the stray rejection kills the process (a NOT NULL violation in a POST took the API down).
// drizzle's bun-sql session only calls begin(fn) and, for nested transactions, savepoint(fn).
function withManualTransactions(conn: Reserved): Reserved {
  let n = 0;
  const run = async <T>(open: string, ok: string, undo: string, fn: (c: Reserved) => Promise<T>): Promise<T> => {
    await conn.unsafe(open);
    try {
      const r = await fn(client);
      await conn.unsafe(ok);
      return r;
    } catch (err) {
      await conn.unsafe(undo).catch(() => {});
      throw err;
    }
  };
  const client: Reserved = new Proxy(conn, {
    get(target, prop) {
      if (prop === "begin") return <T>(fn: (c: Reserved) => Promise<T>) => run("begin", "commit", "rollback", fn);
      if (prop === "savepoint")
        return <T>(fn: (c: Reserved) => Promise<T>) => {
          const sp = `sp_${++n}`;
          return run(`savepoint ${sp}`, `release savepoint ${sp}`, `rollback to savepoint ${sp}`, fn);
        };
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return client;
}

// Wraps one HTTP request; returns the connection to the pool clean afterwards (or drops it when
// the reset fails, so a tenant-scoped session can never be handed to the next request).
export async function requestScope<T>(fn: () => Promise<T>): Promise<T> {
  const s: Scope = {};
  try {
    return await scope.run(s, fn);
  } finally {
    if (s.conn) {
      const conn = s.conn;
      s.db = undefined;
      s.conn = undefined;
      try {
        await conn`reset role`;
        await conn`reset app.org`;
        conn.release();
      } catch {
        await conn.close().catch(() => {});
      }
    }
  }
}
