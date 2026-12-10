// App access resolution -- apps/docs/src/content/docs/engineering/architecture.md §3, the one place the rule lives:
//
//   user U may open app A in org O (and team T, for a team-scoped A) iff
//     1. A is installed for O                          (projects.org_apps)
//     2. and either U is an owner/admin of O           (auth.member.role)
//        or U belongs to a team of O that uses A       (auth.team_member + projects.team_apps)
//           -- for a team-scoped A, that team must be T itself.
//        or (org apps) O opened A to every member      (projects.org_apps.config.audience = "org")
//        or (WebLab, D36) O has a WebLab rig open to the whole org (weblab.rigs.audience = "org"):
//           every org member gets WebLab (and sees those rigs).
//   Every app is an org app since D43: teams hold grants on it (role + scope, src/access/app-view.ts).
//
// What U then sees and may do inside A (role, scope) is src/access/app-view.ts (D43).
// apps/web never re-derives this; it renders getMeContext's output and guards routes with it.
import { and, eq, inArray, sql } from "drizzle-orm";
import { APP_CATALOG, isAppSlug, maxRole, parseGrantScope, type AppRole, type AppSlug, type EffectiveRole, type MeContext } from "@zc8/types";
import { ownerDb as db } from "../db/client";
import { member, organization, team, teamMember, user } from "../db/auth/schema";
import { orgApps, teamApps, projects } from "../db/projects/schema";
import { rigs } from "../db/weblab/schema";
import { ssoBlockedOrgs } from "../login/policy";

const ADMIN_ROLES = new Set(["owner", "admin"]);

export async function getMeContext(userId: string): Promise<MeContext | null> {
  const [u] = await db
    .select({ id: user.id, name: user.name, email: user.email, platformRole: user.role })
    .from(user)
    .where(eq(user.id, userId));
  if (!u) return null;

  let memberships = await db
    .select({ orgId: organization.id, slug: organization.slug, name: organization.name, role: member.role })
    .from(member)
    .innerJoin(organization, eq(organization.id, member.organizationId))
    .where(eq(member.userId, userId));
  // An org that requires its own SSO (D61, src/login/policy.ts) doesn't count until this user has
  // signed in through one of its providers; GET /api/me/login-required tells the web which.
  const blocked = await ssoBlockedOrgs(userId, memberships, u.platformRole === "admin");
  if (blocked.size) memberships = memberships.filter((m) => !blocked.has(m.orgId));
  if (memberships.length === 0) return { user: u, orgs: [] };

  const orgIds = memberships.map((m) => m.orgId);
  const [installedRows, teamRows, myTeamRows, openRigs] = await Promise.all([
    db.select().from(orgApps).where(inArray(orgApps.organizationId, orgIds)),
    db
      .select({ id: projects.id, orgId: projects.organizationId, slug: projects.slug, name: sql<string>`coalesce(${projects.displayName}->>'pt', ${projects.displayName}->>'en', ${team.name})` })
      .from(projects)
      .innerJoin(team, eq(team.id, projects.id))
      .where(and(inArray(projects.organizationId, orgIds), eq(projects.isActive, true))),
    db.select({ teamId: teamMember.teamId }).from(teamMember).where(eq(teamMember.userId, userId)),
    db.selectDistinct({ orgId: rigs.organizationId }).from(rigs).where(and(inArray(rigs.organizationId, orgIds), eq(rigs.audience, "org"), eq(rigs.enabled, true))),
  ]);
  const openWeblab = new Set(openRigs.map((r) => r.orgId));
  const moduleRows = teamRows.length
    ? await db.select().from(teamApps).where(inArray(teamApps.teamId, teamRows.map((t) => t.id)))
    : [];

  const myTeams = new Set(myTeamRows.map((r) => r.teamId));
  const modulesOf = (teamId: string) =>
    moduleRows.filter((m) => m.teamId === teamId && isAppSlug(m.appSlug)).map((m) => m.appSlug as AppSlug);

  return {
    user: u,
    orgs: memberships.map((m) => {
      const isAdmin = ADMIN_ROLES.has(m.role);
      const installed = new Set(installedRows.filter((r) => r.organizationId === m.orgId).map((r) => r.appSlug));
      const orgTeams = teamRows.filter((t) => t.orgId === m.orgId);
      const visibleTeams = orgTeams.filter((t) => isAdmin || myTeams.has(t.id));

      const orgScoped = (Object.keys(APP_CATALOG) as AppSlug[]).filter(
        (a) => APP_CATALOG[a].scope === "org" && installed.has(a),
      );
      const usedByMyTeams = new Set(visibleTeams.filter((t) => myTeams.has(t.id)).flatMap((t) => modulesOf(t.id)));
      // An org app whose install is configured { "audience": "org" } is open to every member
      // (Smart Buildings: students search software and book rooms without joining a team, D42).
      const openToOrg = new Set(installedRows.filter((r) => r.organizationId === m.orgId && (r.config as { audience?: string } | null)?.audience === "org").map((r) => r.appSlug));
      if (openWeblab.has(m.orgId)) openToOrg.add("weblab");

      const apps = orgScoped.filter((a) => isAdmin || usedByMyTeams.has(a) || openToOrg.has(a));
      // Main-view role per app (D43): the best org-wide grant among my teams, else viewer.
      const roles: Partial<Record<AppSlug, EffectiveRole>> = {};
      for (const a of apps) {
        if (isAdmin) roles[a] = "admin";
        else {
          const best = moduleRows
            .filter((r) => r.appSlug === a && myTeams.has(r.teamId) && parseGrantScope(r.scope).kind === "org")
            .reduce<EffectiveRole | null>((acc, r) => maxRole(acc, r.role as AppRole), null);
          roles[a] = best ?? "viewer";
        }
      }
      return {
        id: m.orgId,
        slug: m.slug,
        name: m.name,
        role: m.role,
        installed: (Object.keys(APP_CATALOG) as AppSlug[]).filter((a) => installed.has(a)),
        apps,
        roles,
        teams: visibleTeams.map((t) => ({
          id: t.id,
          slug: t.slug,
          name: t.name,
          isMember: myTeams.has(t.id),
          apps: modulesOf(t.id).filter((a) => APP_CATALOG[a].scope === "team" && installed.has(a)),
          instances: moduleRows
            .filter((m) => m.teamId === t.id && isAppSlug(m.appSlug) && installed.has(m.appSlug))
            .map((m) => ({ app: m.appSlug as AppSlug, scope: APP_CATALOG[m.appSlug as AppSlug].scope, label: m.label, role: m.role as AppRole, grant: parseGrantScope(m.scope) })),
        })),
      };
    }),
  };
}

// Server-side check for API routes that serve one app's data (same rule as above). Not wired
// into the data routes yet -- see apps/docs/src/content/docs/engineering/architecture.md roadmap.
export async function canUseApp(userId: string, orgSlug: string, app: AppSlug, teamSlug?: string): Promise<boolean> {
  const ctx = await getMeContext(userId);
  const org = ctx?.orgs.find((o) => o.slug === orgSlug);
  if (!org) return false;
  if (APP_CATALOG[app].scope === "org") return org.apps.includes(app);
  return org.teams.some((t) => t.slug === teamSlug && t.apps.includes(app));
}
