// D89/D90/D91: SQL over the org's data lake.
//   GET  /api/orgs/:org/lake/schema          [Data analysis app]  the views and their columns
//   POST /api/orgs/:org/lake/sql             [Data analysis app]  { sql, format?: json | csv | parquet }
//   GET  /api/orgs/:org/lake/usage           [Data analysis app]  this month's usage, the plan's allowances
//   GET  /api/orgs/:org/admin/usage          [org owners/admins]  the same, for Administration › Plan & usage (D91)
//   GET  /api/v1/lake/schema                 [key scope lake]
//   POST /api/v1/lake/sql                    [key scope lake]     same body; for scripts, notebooks, BI tools
// Every query is one SELECT over the org's views (src/lake/sql.ts). JSON answers stop at 10,000 rows
// (truncated: true); csv/parquet return up to 5,000,000 rows as a file. Bytes scanned and downloaded are
// metered (src/billing/usage.ts) and refused with 402 once the plan's allowance (and any allowed overage) is used.
import { Elysia, t } from "elysia";
import { resolveAccess, isDenied } from "../access/guard";
import { requireKey } from "../access/api-keys";
import { lakeConfig } from "../lake/duck";
import { LakeSqlError, lakeSchema, runOrgSql, runOrgSqlFile } from "../lake/sql";
import { monthOf, monthUsage, planUsage, recordUsage, usageGate, CHARGED_METRICS } from "../billing/usage";
import { orgSetting } from "../settings/store";
import { requireOrgAdmin } from "../access/org-admin";

async function usageView(orgId: string) {
  const [plan, used, budget] = await Promise.all([planUsage(orgId), monthUsage(orgId), orgSetting(orgId, "usage.overageBudgetCents")]);
  return { month: monthOf(), plan: plan.code, used, allowance: plan.allowance, prices: plan.prices, charged: CHARGED_METRICS, overageBudgetCents: Number(budget ?? 0), configured: !!lakeConfig() };
}

type Set = { status?: number | string; headers: Record<string, string | number> };
const fail = (set: Set, status: number, error: string) => {
  set.status = status;
  return { error };
};

const body = t.Object({ sql: t.String({ maxLength: 20_000 }), format: t.Optional(t.String()) });

async function runSql(orgId: string, b: { sql: string; format?: string }, set: Set, via: "app" | "api") {
  if (!lakeConfig()) return fail(set, 503, "the data lake isn't configured on this install");
  const format = (b.format ?? "json").toLowerCase();
  if (!["json", "csv", "parquet"].includes(format)) return fail(set, 400, "format: json, csv or parquet");
  const gate = (await usageGate(orgId, "lake.scan_bytes")) ?? (format !== "json" ? await usageGate(orgId, "lake.download_bytes") : null);
  if (gate) return fail(set, 402, gate);
  try {
    if (format === "json") {
      const r = await runOrgSql(orgId, b.sql);
      await recordUsage(orgId, "lake.scan_bytes", r.bytesScanned);
      if (via === "api") await recordUsage(orgId, "api.requests", 1);
      return r;
    }
    const f = await runOrgSqlFile(orgId, b.sql, format as "csv" | "parquet");
    await recordUsage(orgId, "lake.scan_bytes", f.bytesScanned);
    await recordUsage(orgId, "lake.download_bytes", f.size);
    if (via === "api") await recordUsage(orgId, "api.requests", 1);
    const name = `zc8-${new Date().toISOString().slice(0, 19).replaceAll(":", "")}.${format}`;
    return new Response(f.stream(), {
      headers: {
        "content-length": String(f.size),
        "content-type": format === "parquet" ? "application/vnd.apache.parquet" : "text/csv; charset=utf-8",
        "content-disposition": `attachment; filename="${name}"`,
        "x-zc8-bytes-scanned": String(f.bytesScanned),
        "x-zc8-ms": String(f.ms),
      },
    });
  } catch (e) {
    if (e instanceof LakeSqlError) return fail(set, e.status, e.message);
    console.error("[lake] query failed:", e);
    return fail(set, 502, "the data lake didn't answer: try again shortly");
  }
}

async function schema(set: Set) {
  if (!lakeConfig()) return fail(set, 503, "the data lake isn't configured on this install");
  try {
    return { views: await lakeSchema() };
  } catch (e) {
    console.error("[lake] schema failed:", e);
    return fail(set, 502, "the data lake didn't answer: try again shortly");
  }
}

export const lakeRoutes = new Elysia()
  .get("/api/orgs/:org/lake/schema", async ({ request, set, params }) => {
    const a = await resolveAccess(request, ["analysis"], { orgParam: "org" }, params);
    if (isDenied(a) || a.kind !== "user") return fail(set, isDenied(a) ? a.status : 403, isDenied(a) ? a.error : "not for service tokens");
    return schema(set);
  })
  .post(
    "/api/orgs/:org/lake/sql",
    async ({ request, set, params, body: b }) => {
      const a = await resolveAccess(request, ["analysis"], { orgParam: "org" }, params);
      if (isDenied(a) || a.kind !== "user") return fail(set, isDenied(a) ? a.status : 403, isDenied(a) ? a.error : "not for service tokens");
      return runSql(a.orgId, b, set, "app");
    },
    { body },
  )
  .get("/api/orgs/:org/lake/usage", async ({ request, set, params }) => {
    const a = await resolveAccess(request, ["analysis"], { orgParam: "org" }, params);
    if (isDenied(a) || a.kind !== "user") return fail(set, isDenied(a) ? a.status : 403, isDenied(a) ? a.error : "not for service tokens");
    return usageView(a.orgId);
  })
  .get("/api/orgs/:org/admin/usage", async ({ request, set, params }) => {
    const a = await requireOrgAdmin(request, set, params.org);
    if ("error" in a) return a;
    return usageView(a.org.id);
  })
  .get("/api/v1/lake/schema", async ({ request, set }) => {
    const k = await requireKey(request, set, "lake");
    if ("error" in k) return k;
    return schema(set);
  }, { detail: { summary: "The lake's views and columns", tags: ["api-v1"] } })
  .post(
    "/api/v1/lake/sql",
    async ({ request, set, body: b }) => {
      const k = await requireKey(request, set, "lake");
      if ("error" in k) return k;
      return runSql(k.orgId, b, set, "api");
    },
    { body, detail: { summary: "SQL over the org's data lake (one SELECT; json, csv or parquet)", tags: ["api-v1"] } },
  );
