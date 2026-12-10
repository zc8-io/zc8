import { Elysia, t } from "elysia";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { ownerDb as db } from "../db/client";
import { organization, team } from "../db/auth/schema";
import { teamApps, projects } from "../db/projects/schema";
import { publicPages } from "../db/content/schema";
import { brandOf } from "./site";
import { auth } from "../lib/auth";

// Teams are shown to signed-in people only: a visitor sees the org's public page, its public displays and
// shared dashboards (by link), never who works in it.
const signedIn = async (request: Request) => !!(await auth.api.getSession({ headers: request.headers }).catch(() => null));

// Public, unauthenticated content for the "each org/team gets a single public page, no
// redeploy needed" pages (apps/web's /, /$org, /$org/$project public views). Deliberately
// reads straight from auth.organization/auth.team for name/slug (no duplication) and from
// content.public_pages for the actual page copy -- a new org/team's public page is a row in
// the latter, never a new route or a rebuild.
// Enabled team-scoped modules (projects.project_modules row existence) per project id. Public on
// purpose: knowing a team *has* a telemetry app isn't sensitive -- opening it is still gated by
// each app route's own requireSession.
async function modulesByProject(projectIds: string[]) {
  const byProject = new Map<string, string[]>();
  if (projectIds.length === 0) return byProject;
  const rows = await db.select().from(teamApps).where(inArray(teamApps.teamId, projectIds));
  for (const r of rows) byProject.set(r.teamId, [...(byProject.get(r.teamId) ?? []), r.appSlug]);
  return byProject;
}

export const publicRoutes = new Elysia()
  // Root landing page (zc8.example.com) -- lists every organization to link to.
  .get(
    "/api/public/orgs",
    async () => {
      const orgs = await db.select({ slug: organization.slug, name: organization.name }).from(organization);
      return { orgs };
    },
    { detail: { summary: "List organizations for the public landing page", tags: ["public"] } },
  )
  // Org-level public page (zc8.example.com/{org}) -- the page content (if authored) plus the
  // org's teams, so the page can always at least link onward even with no content row yet.
  .get(
    "/api/public/pages/:org",
    async ({ params, set, request }) => {
      const [org] = await db.select().from(organization).where(eq(organization.slug, params.org)).limit(1);
      if (!org) {
        set.status = 404;
        return { error: "unknown organization" };
      }
      const [page] = await db
        .select()
        .from(publicPages)
        .where(and(eq(publicPages.organizationId, org.id), isNull(publicPages.teamId)))
        .limit(1);
      const teams = !(await signedIn(request))
        ? []
        : await db
        .select({ id: projects.id, slug: projects.slug, name: sql<string>`coalesce(${projects.displayName}->>'pt', ${projects.displayName}->>'en', ${team.name})` })
        .from(projects)
        .innerJoin(team, eq(team.id, projects.id))
        .where(eq(projects.organizationId, org.id));
      const modules = await modulesByProject(teams.map((t) => t.id));
      return {
        org: { slug: org.slug, name: org.name },
        brand: await brandOf(org.id, org.slug),
        page: page ?? null,
        teams: teams.map(({ id, ...t }) => ({ ...t, modules: modules.get(id) ?? [] })),
      };
    },
    {
      params: t.Object({ org: t.String() }),
      detail: { summary: "Org-level public page", tags: ["public"] },
    },
  )
  // Team-level public page (zc8.example.com/{org}/{team}).
  .get(
    "/api/public/pages/:org/:team",
    async ({ params, set, request }) => {
      // A team's page is for signed-in people (as the team list above); 404, not 401: don't confirm it exists.
      if (!(await signedIn(request))) {
        set.status = 404;
        return { error: "unknown team" };
      }
      const [org] = await db.select().from(organization).where(eq(organization.slug, params.org)).limit(1);
      if (!org) {
        set.status = 404;
        return { error: "unknown organization" };
      }
      const [proj] = await db
        .select({ id: projects.id, name: sql<string>`coalesce(${projects.displayName}->>'pt', ${projects.displayName}->>'en', ${team.name})` })
        .from(projects)
        .innerJoin(team, eq(team.id, projects.id))
        .where(and(eq(projects.organizationId, org.id), eq(projects.slug, params.team)))
        .limit(1);
      if (!proj) {
        set.status = 404;
        return { error: "unknown team" };
      }
      const [page] = await db
        .select()
        .from(publicPages)
        .where(and(eq(publicPages.organizationId, org.id), eq(publicPages.teamId, proj.id)))
        .limit(1);
      const modules = (await modulesByProject([proj.id])).get(proj.id) ?? [];
      return {
        org: { slug: org.slug, name: org.name },
        brand: await brandOf(org.id, org.slug),
        team: { slug: params.team, name: proj.name, modules },
        page: page ?? null,
      };
    },
    {
      params: t.Object({ org: t.String(), team: t.String() }),
      detail: { summary: "Team-level public page", tags: ["public"] },
    },
  );
