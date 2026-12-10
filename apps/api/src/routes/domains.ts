// Custom (white-label) domains, apps/docs/src/content/docs/engineering/decisions.md D17. Path-based tenancy stays the
// model: iot.example.com/imt/maps == zc8.io/imt/maps; a verified host only changes where `/` lands
// (its org's home) and lets the edge issue it a certificate.
//
// Org admins (src/access/org-admin.ts; RLS-bound to the org):
//   GET    /api/orgs/:org/domains                  hostnames + the TXT record each must publish
//   POST   /api/orgs/:org/domains                  { hostname }  (plan limit: maxDomains)
//   POST   /api/orgs/:org/domains/:id/verify       DNS TXT check -> verified_at
//   PATCH  /api/orgs/:org/domains/:id              { isPrimary: true }
//   DELETE /api/orgs/:org/domains/:id
// Public (no auth; only ever reveals verified hostnames, which are public by nature):
//   GET    /api/domains/tls-ask?domain=h            200 = the edge may issue a cert for h (Caddy
//                                                   on_demand_tls `ask`), 404 otherwise
//   GET    /api/public/hosts/:hostname              { org } for apps/web's host -> org redirect
import { Elysia, t } from "elysia";
import { and, asc, eq, isNotNull, ne } from "drizzle-orm";
import { db, ownerDb } from "../db/client";
import { organization } from "../db/auth/schema";
import { orgDomains } from "../db/projects/schema";
import { requireOrgAdmin } from "../access/org-admin";
import { checkLimit, getOrgLimits } from "../billing/limits";
import { hostnameProblem, newVerificationToken, normalizeHostname, platformHosts, txtName, txtValue, verifyDomainTxt } from "../domains/verify";

const pgCode = (err: unknown): string | undefined => {
  const e = err as { code?: string; errno?: string; cause?: { code?: string; errno?: string } };
  return e.cause?.errno ?? e.errno ?? e.cause?.code ?? e.code;
};

const view = (d: typeof orgDomains.$inferSelect) => ({
  id: d.id,
  hostname: d.hostname,
  isPrimary: d.isPrimary,
  verifiedAt: d.verifiedAt,
  lastCheckedAt: d.lastCheckedAt,
  lastCheckError: d.lastCheckError,
  createdAt: d.createdAt,
  // What the org must publish (shown until verified; harmless after).
  txt: d.verificationToken ? { name: txtName(d.hostname), value: txtValue(d.verificationToken) } : null,
});

const idParams = t.Object({ org: t.String(), id: t.String({ format: "uuid" }) });

export const domainRoutes = new Elysia()
  .get(
    "/api/orgs/:org/domains",
    async ({ request, set, params }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      const [rows, limits] = await Promise.all([
        db.select().from(orgDomains).where(eq(orgDomains.organizationId, ctx.org.id)).orderBy(asc(orgDomains.createdAt)),
        getOrgLimits(ctx.org.id),
      ]);
      return {
        domains: rows.map(view),
        limit: limits.maxDomains,
        // Where the hostname itself must point (CNAME), shown in the UI.
        target: process.env.DOMAIN_CNAME_TARGET ?? "edge.zc8.io",
      };
    },
    { params: t.Object({ org: t.String() }), detail: { summary: "An org's custom domains", tags: ["domains"] } },
  )
  .post(
    "/api/orgs/:org/domains",
    async ({ request, set, params, body }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      const hostname = normalizeHostname(body.hostname);
      const problem = hostnameProblem(hostname);
      if (problem) {
        set.status = 400;
        return { error: problem };
      }
      const limit = await checkLimit(ctx.org.id, "domains");
      if (limit) {
        set.status = 402;
        return { error: limit };
      }
      try {
        const [row] = await db
          .insert(orgDomains)
          .values({ organizationId: ctx.org.id, hostname, verificationToken: newVerificationToken() })
          .returning();
        set.status = 201;
        return view(row!);
      } catch (err) {
        // Unique across all orgs -- enforced by the index even though RLS hides other orgs' rows.
        if (pgCode(err) === "23505") {
          set.status = 409;
          return { error: `${hostname} is already registered` };
        }
        throw err;
      }
    },
    {
      params: t.Object({ org: t.String() }),
      body: t.Object({ hostname: t.String({ minLength: 4, maxLength: 260 }) }),
      detail: { summary: "Add a custom domain (unverified)", tags: ["domains"] },
    },
  )
  .post(
    "/api/orgs/:org/domains/:id/verify",
    async ({ request, set, params }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      const [d] = await db.select().from(orgDomains).where(and(eq(orgDomains.id, params.id), eq(orgDomains.organizationId, ctx.org.id)));
      if (!d || !d.verificationToken) {
        set.status = 404;
        return { error: "domain not found" };
      }
      const result = await verifyDomainTxt(d.hostname, d.verificationToken);
      const now = new Date();
      const [row] = await db
        .update(orgDomains)
        .set(result.ok ? { verifiedAt: d.verifiedAt ?? now, lastCheckedAt: now, lastCheckError: null } : { lastCheckedAt: now, lastCheckError: result.error })
        .where(eq(orgDomains.id, d.id))
        .returning();
      if (!result.ok) set.status = 422;
      return view(row!);
    },
    { params: idParams, detail: { summary: "Check the domain's DNS TXT record", tags: ["domains"] } },
  )
  .patch(
    "/api/orgs/:org/domains/:id",
    async ({ request, set, params, body }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      const [d] = await db.select().from(orgDomains).where(and(eq(orgDomains.id, params.id), eq(orgDomains.organizationId, ctx.org.id)));
      if (!d) {
        set.status = 404;
        return { error: "domain not found" };
      }
      if (body.isPrimary && !d.verifiedAt) {
        set.status = 400;
        return { error: "verify the domain before making it primary" };
      }
      await db.transaction(async (tx) => {
        if (body.isPrimary) {
          await tx.update(orgDomains).set({ isPrimary: false }).where(and(eq(orgDomains.organizationId, ctx.org.id), ne(orgDomains.id, d.id)));
        }
        await tx.update(orgDomains).set({ isPrimary: body.isPrimary }).where(eq(orgDomains.id, d.id));
      });
      return { ok: true };
    },
    { params: idParams, body: t.Object({ isPrimary: t.Boolean() }), detail: { summary: "Set the primary domain", tags: ["domains"] } },
  )
  .delete(
    "/api/orgs/:org/domains/:id",
    async ({ request, set, params }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      const [row] = await db
        .delete(orgDomains)
        .where(and(eq(orgDomains.id, params.id), eq(orgDomains.organizationId, ctx.org.id)))
        .returning({ id: orgDomains.id });
      if (!row) {
        set.status = 404;
        return { error: "domain not found" };
      }
      return { ok: true };
    },
    { params: idParams, detail: { summary: "Remove a custom domain", tags: ["domains"] } },
  )
  // Cross-org by nature (any host -> its org), unauthenticated: ownerDb, verified rows only.
  .get(
    "/api/domains/tls-ask",
    async ({ query, set }) => {
      const host = normalizeHostname(query.domain ?? "");
      if (platformHosts().some((p) => host === p || host.endsWith(`.${p}`))) return "ok";
      const [d] = await ownerDb
        .select({ id: orgDomains.id })
        .from(orgDomains)
        .where(and(eq(orgDomains.hostname, host), isNotNull(orgDomains.verifiedAt)));
      if (!d) {
        set.status = 404;
        return "unknown domain";
      }
      return "ok";
    },
    { query: t.Object({ domain: t.Optional(t.String()) }), detail: { summary: "Edge on-demand TLS check", tags: ["domains"] } },
  )
  .get(
    "/api/public/hosts/:hostname",
    async ({ params, set }) => {
      const host = normalizeHostname(params.hostname);
      const [row] = await ownerDb
        .select({ org: organization.slug, name: organization.name })
        .from(orgDomains)
        .innerJoin(organization, eq(organization.id, orgDomains.organizationId))
        .where(and(eq(orgDomains.hostname, host), isNotNull(orgDomains.verifiedAt)));
      if (!row) {
        set.status = 404;
        return { error: "unknown host" };
      }
      return row;
    },
    { params: t.Object({ hostname: t.String({ maxLength: 260 }) }), detail: { summary: "Which org a white-label host belongs to", tags: ["domains"] } },
  );
