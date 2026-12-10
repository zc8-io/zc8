// An org's public face: its landing pages (content.public_pages) and white-label branding
// (content.branding, plan feature `white_label`).
//
//   GET    /api/orgs/:org/site                     owners/admins: the org page, every team page, branding
//   PUT    /api/orgs/:org/site/pages               { team: slug | null, tagline, body, websiteUrl?, links? }
//   PUT    /api/orgs/:org/site/branding            { name }                  (needs the plan feature)
//   PUT    /api/orgs/:org/site/branding/logo       raw image body (Content-Type png/jpeg/webp/svg+xml, <= 512 KB)
//   DELETE /api/orgs/:org/site/branding/logo
//   GET    /api/public/brand/:org/logo             the logo (public; ETag, cached)
//
// Platform admins pass requireOrgAdmin for every org, so the platform console edits branding
// through these same endpoints.
import { createHash } from "node:crypto";
import { Elysia, t } from "elysia";
import { and, eq, isNull } from "drizzle-orm";
import { db, ownerDb } from "../db/client";
import { organization, team } from "../db/auth/schema";
import { projects } from "../db/projects/schema";
import { branding, publicPages } from "../db/content/schema";
import { getOrgLimits } from "../billing/limits";
import { requireOrgAdmin } from "../access/org-admin";

const LOGO_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/svg+xml"]);
const LOGO_MAX = 512 * 1024;

export type Brand = { name: string | null; logoUrl: string | null } | null;

// What the public pages and the header show: the org's branding, only while its plan allows it.
// Read with the owner pool: public, before any tenant is bound.
export async function brandOf(orgId: string, orgSlug: string): Promise<Brand> {
  const [b] = await ownerDb.select({ name: branding.name, sha: branding.logoSha }).from(branding).where(eq(branding.organizationId, orgId));
  if (!b || (!b.name && !b.sha)) return null;
  if (!(await getOrgLimits(orgId)).whiteLabel) return null;
  return { name: b.name, logoUrl: b.sha ? `/api/public/brand/${orgSlug}/logo?v=${b.sha.slice(0, 12)}` : null };
}

const URL_RE = "^https?://[^\\s]+$";
const pageBody = t.Object({
  team: t.Union([t.String(), t.Null()]),
  tagline: t.String({ maxLength: 200 }),
  body: t.String({ maxLength: 20_000 }),
  websiteUrl: t.Optional(t.Union([t.String({ pattern: URL_RE, maxLength: 300 }), t.Null()])),
  links: t.Optional(t.Array(t.Object({ label: t.String({ minLength: 1, maxLength: 60 }), url: t.String({ pattern: URL_RE, maxLength: 300 }) }), { maxItems: 12 })),
});

// The kind of image the bytes really are (never trust the declared type alone).
function sniff(buf: Buffer): string | null {
  if (buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.length > 12 && buf.subarray(0, 4).toString("latin1") === "RIFF" && buf.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  const head = buf.subarray(0, 1024).toString("utf8").trimStart();
  if (/^(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*(<!DOCTYPE svg[^>]*>\s*)?<svg[\s>]/i.test(head)) return "image/svg+xml";
  return null;
}
export { sniff as sniffImage };

export const siteRoutes = new Elysia()
  .get("/api/orgs/:org/site", async ({ request, set, params }) => {
    const ctx = await requireOrgAdmin(request, set, params.org);
    if ("error" in ctx) return ctx;
    const rows = await db.select().from(publicPages).where(eq(publicPages.organizationId, ctx.org.id));
    const teams = await db.select({ id: projects.id, slug: projects.slug, name: team.name }).from(projects).innerJoin(team, eq(team.id, projects.id)).where(eq(projects.organizationId, ctx.org.id)).orderBy(team.name);
    const [b] = await db.select({ name: branding.name, sha: branding.logoSha }).from(branding).where(eq(branding.organizationId, ctx.org.id));
    const limits = await getOrgLimits(ctx.org.id);
    const page = (teamId: string | null) => {
      const p = rows.find((r) => r.teamId === teamId);
      return p ? { tagline: p.tagline, body: p.body, websiteUrl: p.websiteUrl, links: p.links ?? [], updatedAt: p.updatedAt } : null;
    };
    return {
      org: { slug: ctx.org.slug, name: ctx.org.name, page: page(null) },
      teams: teams.map((tm) => ({ slug: tm.slug, name: tm.name, page: page(tm.id) })),
      branding: {
        allowed: limits.whiteLabel,
        plan: limits.code,
        name: b?.name ?? null,
        logoUrl: b?.sha ? `/api/public/brand/${ctx.org.slug}/logo?v=${b.sha.slice(0, 12)}` : null,
      },
    };
  })
  .put(
    "/api/orgs/:org/site/pages",
    async ({ request, set, params, body }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      let teamId: string | null = null;
      if (body.team) {
        const [p] = await db.select({ id: projects.id }).from(projects).where(and(eq(projects.organizationId, ctx.org.id), eq(projects.slug, body.team)));
        if (!p) {
          set.status = 404;
          return { error: "unknown team" };
        }
        teamId = p.id;
      }
      const values = { tagline: body.tagline.trim(), body: body.body, websiteUrl: body.websiteUrl || null, links: body.links ?? [], updatedAt: new Date() };
      const where = and(eq(publicPages.organizationId, ctx.org.id), teamId ? eq(publicPages.teamId, teamId) : isNull(publicPages.teamId));
      // unique(org, team) doesn't catch two org pages (NULL team ids are distinct): update first.
      const [row] = await db.update(publicPages).set(values).where(where).returning({ id: publicPages.id });
      if (!row) await db.insert(publicPages).values({ organizationId: ctx.org.id, teamId, ...values });
      return { ok: true };
    },
    { body: pageBody },
  )
  .put(
    "/api/orgs/:org/site/branding",
    async ({ request, set, params, body }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      if (!(await getOrgLimits(ctx.org.id)).whiteLabel) {
        set.status = 403;
        return { error: "white-label branding is an Enterprise plan feature" };
      }
      const name = body.name?.trim() || null;
      await db.insert(branding).values({ organizationId: ctx.org.id, name }).onConflictDoUpdate({ target: branding.organizationId, set: { name, updatedAt: new Date() } });
      return { ok: true };
    },
    { body: t.Object({ name: t.Union([t.String({ maxLength: 60 }), t.Null()]) }) },
  )
  .put(
    "/api/orgs/:org/site/branding/logo",
    async ({ request, set, params }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      if (!(await getOrgLimits(ctx.org.id)).whiteLabel) {
        set.status = 403;
        return { error: "white-label branding is an Enterprise plan feature" };
      }
      const buf = Buffer.from(await request.arrayBuffer());
      if (!buf.length || buf.length > LOGO_MAX) {
        set.status = 413;
        return { error: "the logo must be at most 512 KB" };
      }
      const mime = sniff(buf);
      if (!mime || !LOGO_TYPES.has(mime)) {
        set.status = 415;
        return { error: "PNG, JPEG, WebP or SVG only" };
      }
      const sha = createHash("sha256").update(buf).digest("hex");
      await db
        .insert(branding)
        .values({ organizationId: ctx.org.id, logo: buf, logoMime: mime, logoSha: sha })
        .onConflictDoUpdate({ target: branding.organizationId, set: { logo: buf, logoMime: mime, logoSha: sha, updatedAt: new Date() } });
      return { ok: true, logoUrl: `/api/public/brand/${ctx.org.slug}/logo?v=${sha.slice(0, 12)}` };
    },
    { parse: "none" },
  )
  .delete("/api/orgs/:org/site/branding/logo", async ({ request, set, params }) => {
    const ctx = await requireOrgAdmin(request, set, params.org);
    if ("error" in ctx) return ctx;
    await db.update(branding).set({ logo: null, logoMime: null, logoSha: null, updatedAt: new Date() }).where(eq(branding.organizationId, ctx.org.id));
    return { ok: true };
  })
  .get("/api/public/brand/:org/logo", async ({ params, set, request }) => {
    const [row] = await ownerDb
      .select({ id: organization.id, logo: branding.logo, mime: branding.logoMime, sha: branding.logoSha })
      .from(organization)
      .innerJoin(branding, eq(branding.organizationId, organization.id))
      .where(eq(organization.slug, params.org));
    if (!row?.logo || !row.sha || !(await getOrgLimits(row.id)).whiteLabel) {
      set.status = 404;
      return { error: "no logo" };
    }
    const etag = `"${row.sha.slice(0, 32)}"`;
    const headers: Record<string, string> = {
      "content-type": row.mime ?? "application/octet-stream",
      etag,
      "cache-control": "public, max-age=86400",
      "x-content-type-options": "nosniff",
      // An SVG opened directly must not run script.
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; img-src data:",
    };
    if (request.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers });
    return new Response(new Uint8Array(row.logo), { headers });
  });
