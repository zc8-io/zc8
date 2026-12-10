// Admin console > API keys (DECISIONS.md D48): org owners/admins create keys for external
// platforms (src/access/api-keys.ts, /api/v1). The token is returned once, never stored.
//   GET    /api/orgs/:org/admin/api-keys
//   POST   /api/orgs/:org/admin/api-keys          { name, scopes: ("read"|"stream"|"commands"|"lake")[], expiresInDays? }
//          kind "publishable" (D90, browser apps): { name, kind, origins: ["https://app.example.com"], deviceIds?: [...] }
//          -- read + stream only, its token zpk1_{id} is public (shown in the list), exchanged at POST /api/v1/token
//   DELETE /api/orgs/:org/admin/api-keys/:id      revoke (every replica forgets it at once)
import { Elysia, t } from "elysia";
import { and, desc, eq, isNull } from "drizzle-orm";
import { db } from "../db/client";
import { apiKeys, API_KEY_SCOPES } from "../db/access/schema";
import { devices } from "../db/schema";
import { inArray } from "drizzle-orm";
import { parseOrigins } from "../access/dev-tokens";
import { requireOrgAdmin } from "../access/org-admin";
import { forgetKeys, newKey, parseScopes } from "../access/api-keys";
import { busPublish, busSubscribe } from "../lib/bus";

busSubscribe("apikeys.revoked", () => forgetKeys());

export const adminApiKeyRoutes = new Elysia({ prefix: "/api/orgs/:org/admin/api-keys" })
  .get(
    "/",
    async ({ request, set, params }) => {
      const a = await requireOrgAdmin(request, set, params.org);
      if ("error" in a) return a;
      const rows = await db.select().from(apiKeys).where(eq(apiKeys.organizationId, a.org.id)).orderBy(desc(apiKeys.createdAt));
      return {
        scopes: API_KEY_SCOPES,
        keys: rows.map((r) => ({
          id: r.id,
          name: r.name,
          kind: r.kind,
          scopes: parseScopes(r.scopes),
          createdAt: r.createdAt,
          lastUsedAt: r.lastUsedAt,
          expiresAt: r.expiresAt,
          revokedAt: r.revokedAt,
          prefix: r.kind === "publishable" ? `zpk1_${r.id.replaceAll("-", "")}` : `zk1_${r.id.replaceAll("-", "").slice(0, 8)}…`,
          // publishable keys are public by design: the whole token is shown
          token: r.kind === "publishable" ? `zpk1_${r.id.replaceAll("-", "")}` : undefined,
          origins: parseOrigins(r.origins),
          deviceIds: r.deviceIds ?? null,
        })),
      };
    },
    { params: t.Object({ org: t.String() }), detail: { summary: "API keys of the org", tags: ["admin"] } },
  )
  .post(
    "/",
    async ({ request, set, params, body }) => {
      const a = await requireOrgAdmin(request, set, params.org);
      if ("error" in a) return a;
      const expiresAt = body.expiresInDays ? new Date(Date.now() + body.expiresInDays * 86_400_000) : null;
      if (body.kind === "publishable") {
        const origins = (body.origins ?? []).map((o) => o.trim().replace(/\/+$/, ""));
        if (!origins.length || origins.some((o) => !/^https?:\/\/[a-z0-9.-]+(:\d+)?$/i.test(o))) {
          set.status = 400;
          return { error: "origins: one or more exact origins, e.g. https://app.example.com or http://localhost:5173" };
        }
        let deviceIds: string[] | null = null;
        if (body.deviceIds?.length) {
          const ids = [...new Set(body.deviceIds.map((d) => d.toLowerCase()))];
          const mine = await db.select({ id: devices.id }).from(devices).where(and(eq(devices.organization_id, a.org.id), inArray(devices.id, ids)));
          if (mine.length !== ids.length) {
            set.status = 400;
            return { error: "deviceIds: devices of this organization only" };
          }
          deviceIds = ids;
        }
        const k = newKey(); // the secret part is never used: a publishable key is its id
        await db.insert(apiKeys).values({ id: k.id, organizationId: a.org.id, name: body.name.trim(), secretSha256: k.secretSha256, scopes: "read,stream", kind: "publishable", origins: origins.join(","), deviceIds, createdBy: a.userId, expiresAt });
        busPublish("apikeys.revoked"); // refresh CORS origins on every replica
        set.status = 201;
        return { id: k.id, token: `zpk1_${k.id.replaceAll("-", "")}`, kind: "publishable", scopes: ["read", "stream"], origins, deviceIds, expiresAt };
      }
      const scopes = parseScopes(body.scopes.join(","));
      if (!scopes.length) {
        set.status = 400;
        return { error: `scopes: one or more of ${API_KEY_SCOPES.join(", ")}` };
      }
      const k = newKey();
      await db.insert(apiKeys).values({ id: k.id, organizationId: a.org.id, name: body.name.trim(), secretSha256: k.secretSha256, scopes: scopes.join(","), createdBy: a.userId, expiresAt });
      set.status = 201;
      return { id: k.id, token: k.token, kind: "secret", scopes, expiresAt };
    },
    {
      params: t.Object({ org: t.String() }),
      body: t.Object({
        name: t.String({ minLength: 1, maxLength: 100 }),
        scopes: t.Array(t.String(), { maxItems: 5 }),
        expiresInDays: t.Optional(t.Integer({ minimum: 1, maximum: 3650 })),
        kind: t.Optional(t.String()),
        origins: t.Optional(t.Array(t.String({ maxLength: 200 }), { maxItems: 10 })),
        deviceIds: t.Optional(t.Array(t.String({ maxLength: 40 }), { maxItems: 500 })),
      }),
      detail: { summary: "Create an API key (token returned once)", tags: ["admin"] },
    },
  )
  .delete(
    "/:id",
    async ({ request, set, params }) => {
      const a = await requireOrgAdmin(request, set, params.org);
      if ("error" in a) return a;
      const [r] = await db.update(apiKeys).set({ revokedAt: new Date() }).where(and(eq(apiKeys.id, params.id), eq(apiKeys.organizationId, a.org.id), isNull(apiKeys.revokedAt))).returning({ id: apiKeys.id });
      if (!r) {
        set.status = 404;
        return { error: "not found" };
      }
      busPublish("apikeys.revoked");
      return { ok: true };
    },
    { params: t.Object({ org: t.String(), id: t.String() }), detail: { summary: "Revoke an API key", tags: ["admin"] } },
  );
