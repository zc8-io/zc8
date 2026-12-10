// Admin console API (apps/docs/src/content/docs/engineering/decisions.md D6). Only what Better Auth's organization plugin
// doesn't already provide: members, invitations, team create/delete and team membership go
// straight from apps/web to Better Auth (authClient.organization.*), which enforces its own
// owner/admin permissions. This file covers the zc8-specific layer on top:
//
//   GET    /api/orgs/:org/admin                         org overview (plan, usage, apps, teams, members, invitations)
//   PUT    /api/orgs/:org/apps/:app                     install an app (must be in the org's plan)
//   DELETE /api/orgs/:org/apps/:app                     uninstall (also disables it on every team)
//   PATCH  /api/orgs/:org/apps/:app                     { audience: "teams" | "org" } -- "org" opens it to every member (D42/D43)
//   PUT    /api/orgs/:org/teams/:team/apps/:app         enable an installed app for a team (viewer, whole org)
//   PATCH  /api/orgs/:org/teams/:team/apps/:app         { label?, config?, role?, scope? } -- the grant (D43)
//   DELETE /api/orgs/:org/teams/:team/apps/:app
//   PATCH  /api/orgs/:org/teams/:team                   display name
//   PATCH  /api/orgs/:org/teams/:team/members/:userId   team role (lead | member)
//
// Access: the org's owner/admin (auth.member.role) or a platform admin (user.role "admin").
import { Elysia, t } from "elysia";
import { and, count, eq, inArray } from "drizzle-orm";
import { APP_CATALOG, APP_ROLES, APP_SLUGS, isAppSlug, parseGrantScope, scopeKindsFor, type GrantScope } from "@zc8/types";
import { db } from "../db/client";
import { invitation, member, team, teamMember, user } from "../db/auth/schema";
import { orgApps, projects, teamApps } from "../db/projects/schema";
import { assets, deviceGroups, devices } from "../db/schema";
import { players } from "../db/kiosk/schema";
import { getOrgLimits } from "../billing/limits";
import { requireOrgAdmin } from "../access/org-admin";
import { invalidateContext } from "../access/guard";
import { oneOf } from "../lib/one-of";

async function teamInOrg(orgId: string, teamSlug: string) {
  const [row] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.organizationId, orgId), eq(projects.slug, teamSlug)));
  return row;
}

export const adminRoutes = new Elysia()
  .get(
    "/api/orgs/:org/admin",
    async ({ request, set, params }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      const orgId = ctx.org.id;

      const [limits, installed, teamRows, memberRows, teamMemberRows, invites, usage] = await Promise.all([
        getOrgLimits(orgId),
        db.select({ appSlug: orgApps.appSlug, config: orgApps.config }).from(orgApps).where(eq(orgApps.organizationId, orgId)),
        db
          .select({ id: projects.id, slug: projects.slug, displayName: projects.displayName, name: team.name })
          .from(projects)
          .innerJoin(team, eq(team.id, projects.id))
          .where(eq(projects.organizationId, orgId)),
        db
          .select({ memberId: member.id, userId: user.id, name: user.name, email: user.email, role: member.role })
          .from(member)
          .innerJoin(user, eq(user.id, member.userId))
          .where(eq(member.organizationId, orgId)),
        db
          .select({ teamId: teamMember.teamId, userId: teamMember.userId, role: teamMember.role })
          .from(teamMember)
          .innerJoin(team, eq(team.id, teamMember.teamId))
          .where(eq(team.organizationId, orgId)),
        db
          .select({ id: invitation.id, email: invitation.email, role: invitation.role, teamId: invitation.teamId, expiresAt: invitation.expiresAt })
          .from(invitation)
          .where(and(eq(invitation.organizationId, orgId), eq(invitation.status, "pending"))),
        Promise.all([
          db.select({ n: count() }).from(devices).where(eq(devices.organization_id, orgId)),
          db.select({ n: count() }).from(deviceGroups).where(eq(deviceGroups.organization_id, orgId)),
          db.select({ n: count() }).from(players).where(eq(players.organizationId, orgId)),
        ]),
      ]);
      const teamAppRows = teamRows.length
        ? await db.select().from(teamApps).where(inArray(teamApps.teamId, teamRows.map((t) => t.id)))
        : [];
      const installedSet = new Set(installed.map((r) => r.appSlug));
      const teamSlugById = new Map(teamRows.map((t) => [t.id, t.slug]));

      return {
        org: { id: orgId, slug: ctx.org.slug, name: ctx.org.name },
        isPlatformAdmin: ctx.isPlatformAdmin,
        plan: limits,
        usage: {
          teams: teamRows.length,
          members: memberRows.length,
          devices: usage[0][0]?.n ?? 0,
          deviceGroups: usage[1][0]?.n ?? 0,
          players: usage[2][0]?.n ?? 0,
        },
        apps: APP_SLUGS.map((slug) => ({
          slug,
          scope: APP_CATALOG[slug].scope,
          inPlan: limits.includedApps === null || limits.includedApps.includes(slug),
          installed: installedSet.has(slug),
          audience: (installed.find((r) => r.appSlug === slug)?.config as { audience?: string } | undefined)?.audience === "org" ? "org" : "teams",
        })),
        teams: teamRows.map((t) => ({
          id: t.id,
          slug: t.slug,
          name: t.displayName?.pt ?? t.displayName?.en ?? t.name,
          apps: teamAppRows.filter((a) => a.teamId === t.id).map((a) => a.appSlug),
          labels: Object.fromEntries(teamAppRows.filter((a) => a.teamId === t.id && a.label).map((a) => [a.appSlug, a.label])),
          grants: Object.fromEntries(teamAppRows.filter((a) => a.teamId === t.id).map((a) => [a.appSlug, { role: a.role, scope: parseGrantScope(a.scope) }])),
          members: teamMemberRows
            .filter((tm) => tm.teamId === t.id)
            .map((tm) => {
              const m = memberRows.find((mr) => mr.userId === tm.userId);
              return { userId: tm.userId, name: m?.name ?? "", email: m?.email ?? "", role: tm.role };
            }),
        })),
        members: memberRows.map((m) => ({
          ...m,
          teams: teamMemberRows.filter((tm) => tm.userId === m.userId).map((tm) => teamSlugById.get(tm.teamId) ?? ""),
        })),
        invitations: invites.map((i) => ({ ...i, team: i.teamId ? (teamSlugById.get(i.teamId) ?? null) : null })),
      };
    },
    { params: t.Object({ org: t.String() }), detail: { summary: "Org admin overview", tags: ["admin"] } },
  )
  .put(
    "/api/orgs/:org/apps/:app",
    async ({ request, set, params }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      if (!isAppSlug(params.app)) {
        set.status = 400;
        return { error: "unknown app" };
      }
      const limits = await getOrgLimits(ctx.org.id);
      if (limits.includedApps !== null && !limits.includedApps.includes(params.app)) {
        set.status = 402;
        return { error: `"${params.app}" is not included in the ${limits.code} plan` };
      }
      await db.insert(orgApps).values({ organizationId: ctx.org.id, appSlug: params.app }).onConflictDoNothing();
      return { ok: true };
    },
    { params: t.Object({ org: t.String(), app: t.String() }), detail: { summary: "Install an app", tags: ["admin"] } },
  )
  .delete(
    "/api/orgs/:org/apps/:app",
    async ({ request, set, params }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      const orgTeams = db.select({ id: projects.id }).from(projects).where(eq(projects.organizationId, ctx.org.id));
      await db.transaction(async (tx) => {
        await tx.delete(teamApps).where(and(eq(teamApps.appSlug, params.app), inArray(teamApps.teamId, orgTeams)));
        await tx.delete(orgApps).where(and(eq(orgApps.organizationId, ctx.org.id), eq(orgApps.appSlug, params.app)));
      });
      return { ok: true };
    },
    { params: t.Object({ org: t.String(), app: t.String() }), detail: { summary: "Uninstall an app", tags: ["admin"] } },
  )
  // Who uses an installed app: the teams granted it, or every member of the org (D43: e.g. Devices,
  // so any member registers devices; Smart Buildings, so students book rooms).
  .patch(
    "/api/orgs/:org/apps/:app",
    async ({ request, set, params, body }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      const [inst] = await db.select().from(orgApps).where(and(eq(orgApps.organizationId, ctx.org.id), eq(orgApps.appSlug, params.app)));
      if (!inst) {
        set.status = 404;
        return { error: "this app isn't installed" };
      }
      const config = { ...(inst.config ?? {}) } as Record<string, unknown>;
      if (body.audience === "org") config.audience = "org";
      else delete config.audience;
      await db.update(orgApps).set({ config }).where(and(eq(orgApps.organizationId, ctx.org.id), eq(orgApps.appSlug, params.app)));
      invalidateContext();
      return { ok: true };
    },
    { params: t.Object({ org: t.String(), app: t.String() }), body: t.Object({ audience: oneOf(["teams", "org"]) }), detail: { summary: "Open an app to every member, or only to its teams", tags: ["admin"] } },
  )
  .put(
    "/api/orgs/:org/teams/:team/apps/:app",
    async ({ request, set, params }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      const tm = await teamInOrg(ctx.org.id, params.team);
      if (!tm) {
        set.status = 404;
        return { error: "unknown team" };
      }
      const [inst] = await db
        .select()
        .from(orgApps)
        .where(and(eq(orgApps.organizationId, ctx.org.id), eq(orgApps.appSlug, params.app)));
      if (!inst) {
        set.status = 409;
        return { error: "install the app for the organization first" };
      }
      await db.insert(teamApps).values({ teamId: tm.id, appSlug: params.app }).onConflictDoNothing();
      return { ok: true };
    },
    { params: t.Object({ org: t.String(), team: t.String(), app: t.String() }), detail: { summary: "Enable an app for a team", tags: ["admin"] } },
  )
  .delete(
    "/api/orgs/:org/teams/:team/apps/:app",
    async ({ request, set, params }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      const tm = await teamInOrg(ctx.org.id, params.team);
      if (!tm) {
        set.status = 404;
        return { error: "unknown team" };
      }
      await db.delete(teamApps).where(and(eq(teamApps.teamId, tm.id), eq(teamApps.appSlug, params.app)));
      return { ok: true };
    },
    { params: t.Object({ org: t.String(), team: t.String(), app: t.String() }), detail: { summary: "Disable an app for a team", tags: ["admin"] } },
  )
  // An app instance's own name/settings (projects.team_apps label/config).
  .patch(
    "/api/orgs/:org/teams/:team/apps/:app",
    async ({ request, set, params, body }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      const tm = await teamInOrg(ctx.org.id, params.team);
      if (!tm) {
        set.status = 404;
        return { error: "unknown team" };
      }
      // A scope must be one the app understands, and name only this org's assets / device groups
      // (items are the app's own rows, checked by the app when it reads them).
      let scope: GrantScope | undefined;
      if (body.scope !== undefined) {
        scope = parseGrantScope(body.scope);
        if (!isAppSlug(params.app) || !scopeKindsFor(params.app).includes(scope.kind)) {
          set.status = 400;
          return { error: `this app can't be scoped by ${scope.kind}` };
        }
        if ((scope.kind === "assets" || scope.kind === "groups") && scope.ids.length) {
          const table = scope.kind === "assets" ? assets : deviceGroups;
          const found = await db.select({ id: table.id }).from(table).where(and(eq(table.organization_id, ctx.org.id), inArray(table.id, scope.ids)));
          if (found.length !== new Set(scope.ids).size) {
            set.status = 400;
            return { error: `unknown ${scope.kind === "assets" ? "asset" : "device group"}` };
          }
        }
      }
      const [row] = await db
        .update(teamApps)
        .set({
          ...(body.label !== undefined ? { label: body.label?.trim() || null } : {}),
          ...(body.config !== undefined ? { config: body.config } : {}),
          ...(body.role !== undefined ? { role: body.role } : {}),
          ...(scope ? { scope } : {}),
        })
        .where(and(eq(teamApps.teamId, tm.id), eq(teamApps.appSlug, params.app)))
        .returning({ app: teamApps.appSlug });
      if (!row) {
        set.status = 404;
        return { error: "this team does not use that app" };
      }
      return { ok: true };
    },
    {
      params: t.Object({ org: t.String(), team: t.String(), app: t.String() }),
      body: t.Object({
        label: t.Optional(t.Nullable(t.String({ maxLength: 80 }))),
        config: t.Optional(t.Record(t.String(), t.Unknown())),
        role: t.Optional(oneOf([...APP_ROLES])),
        scope: t.Optional(
          t.Object({ kind: oneOf(["org", "owned", "assets", "groups", "items"]), ids: t.Optional(t.Array(t.String({ format: "uuid" }), { maxItems: 500 })) }),
        ),
      }),
      detail: { summary: "Name a team's app grant, set its role and scope (D43)", tags: ["admin"] },
    },
  )
  .patch(
    "/api/orgs/:org/teams/:team",
    async ({ request, set, params, body }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      const tm = await teamInOrg(ctx.org.id, params.team);
      if (!tm) {
        set.status = 404;
        return { error: "unknown team" };
      }
      await db.update(projects).set({ displayName: { pt: body.displayName, en: body.displayName } }).where(eq(projects.id, tm.id));
      return { ok: true };
    },
    {
      params: t.Object({ org: t.String(), team: t.String() }),
      body: t.Object({ displayName: t.String({ minLength: 1, maxLength: 80 }) }),
      detail: { summary: "Rename a team", tags: ["admin"] },
    },
  )
  .patch(
    "/api/orgs/:org/teams/:team/members/:userId",
    async ({ request, set, params, body }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      const tm = await teamInOrg(ctx.org.id, params.team);
      if (!tm) {
        set.status = 404;
        return { error: "unknown team" };
      }
      const [row] = await db
        .update(teamMember)
        .set({ role: body.role })
        .where(and(eq(teamMember.teamId, tm.id), eq(teamMember.userId, params.userId)))
        .returning({ id: teamMember.id });
      if (!row) {
        set.status = 404;
        return { error: "not a member of this team" };
      }
      return { ok: true };
    },
    {
      params: t.Object({ org: t.String(), team: t.String(), userId: t.String() }),
      body: t.Object({ role: oneOf(["lead", "member"]) }),
      detail: { summary: "Set a team member's role", tags: ["admin"] },
    },
  );
