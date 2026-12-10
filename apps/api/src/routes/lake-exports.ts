// D91 first connector -- Integrations › Data exports: a daily Parquet file of the org's readings pushed to its own
// S3-compatible bucket ({prefix}/date=YYYY-MM-DD/readings.parquet). services/output/lake runs them; the bytes sent
// are metered as lake.download_bytes. Org owners/admins only; the secret key is stored encrypted and never returned.
//   GET    /api/orgs/:org/integrations/lake-exports
//   POST   /api/orgs/:org/integrations/lake-exports        { name, endpoint?, region?, bucket, prefix?, pathStyle?, accessKeyId, secret, startDay? }
//   PATCH  /api/orgs/:org/integrations/lake-exports/:id    { enabled?, ... , secret? }
//   DELETE /api/orgs/:org/integrations/lake-exports/:id
import { Elysia, t } from "elysia";
import { and, desc, eq } from "drizzle-orm";
import { db } from "../db/client";
import { lakeExports } from "../db/transport/schema";
import { requireOrgAdmin } from "../access/org-admin";
import { encryptSecret } from "../lib/secrets";

const view = (r: typeof lakeExports.$inferSelect) => {
  const { secretEnc: _s, ...rest } = r;
  return rest;
};
const yesterday = () => new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
const fields = {
  name: t.String({ minLength: 1, maxLength: 100 }),
  endpoint: t.Optional(t.Union([t.String({ pattern: "^https?://[^\\s]+$", maxLength: 300 }), t.Null()])),
  region: t.Optional(t.String({ maxLength: 50 })),
  bucket: t.String({ pattern: "^[a-z0-9][a-z0-9.-]{1,62}$" }),
  prefix: t.Optional(t.String({ pattern: "^[A-Za-z0-9._/-]{0,200}$" })),
  pathStyle: t.Optional(t.Boolean()),
  accessKeyId: t.String({ minLength: 1, maxLength: 200 }),
  secret: t.String({ minLength: 1, maxLength: 500 }),
  startDay: t.Optional(t.String({ pattern: "^\\d{4}-\\d{2}-\\d{2}$" })),
};

export const lakeExportRoutes = new Elysia({ prefix: "/api/orgs/:org/integrations/lake-exports" })
  .get("/", async ({ request, set, params }) => {
    const a = await requireOrgAdmin(request, set, params.org);
    if ("error" in a) return a;
    return { exports: (await db.select().from(lakeExports).where(eq(lakeExports.organizationId, a.org.id)).orderBy(desc(lakeExports.createdAt))).map(view) };
  })
  .post(
    "/",
    async ({ request, set, params, body: b }) => {
      const a = await requireOrgAdmin(request, set, params.org);
      if ("error" in a) return a;
      const [row] = await db
        .insert(lakeExports)
        .values({
          organizationId: a.org.id,
          name: b.name.trim(),
          endpoint: b.endpoint?.replace(/\/+$/, "") || null,
          region: b.region?.trim() || "us-east-1",
          bucket: b.bucket,
          prefix: (b.prefix ?? "zc8").replace(/^\/+|\/+$/g, ""),
          pathStyle: b.pathStyle ?? false,
          accessKeyId: b.accessKeyId.trim(),
          secretEnc: encryptSecret(b.secret),
          startDay: b.startDay ?? yesterday(),
          createdBy: a.userId,
        })
        .returning();
      set.status = 201;
      return { export: view(row!) };
    },
    { body: t.Object(fields) },
  )
  .patch(
    "/:id",
    async ({ request, set, params, body: b }) => {
      const a = await requireOrgAdmin(request, set, params.org);
      if ("error" in a) return a;
      const patch: Partial<typeof lakeExports.$inferInsert> = {};
      if (b.enabled !== undefined) patch.enabled = b.enabled;
      if (b.name) patch.name = b.name.trim();
      if (b.endpoint !== undefined) patch.endpoint = b.endpoint?.replace(/\/+$/, "") || null;
      if (b.region) patch.region = b.region.trim();
      if (b.bucket) patch.bucket = b.bucket;
      if (b.prefix !== undefined) patch.prefix = b.prefix.replace(/^\/+|\/+$/g, "");
      if (b.pathStyle !== undefined) patch.pathStyle = b.pathStyle;
      if (b.accessKeyId) patch.accessKeyId = b.accessKeyId.trim();
      if (b.secret) patch.secretEnc = encryptSecret(b.secret);
      const [row] = await db.update(lakeExports).set(patch).where(and(eq(lakeExports.id, params.id), eq(lakeExports.organizationId, a.org.id))).returning();
      if (!row) {
        set.status = 404;
        return { error: "not found" };
      }
      return { export: view(row) };
    },
    { body: t.Partial(t.Object({ ...fields, enabled: t.Boolean() })) },
  )
  .delete("/:id", async ({ request, set, params }) => {
    const a = await requireOrgAdmin(request, set, params.org);
    if ("error" in a) return a;
    const [row] = await db.delete(lakeExports).where(and(eq(lakeExports.id, params.id), eq(lakeExports.organizationId, a.org.id))).returning({ id: lakeExports.id });
    if (!row) {
      set.status = 404;
      return { error: "not found" };
    }
    return { ok: true };
  });
