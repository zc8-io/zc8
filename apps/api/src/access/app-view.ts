// What one caller sees and may do in one org app (DECISIONS.md D43) -- the one place the rule lives:
//
//   Apps belong to the org. Every app user sees the org's data in the main view, except devices
//   restricted to a team (devices.visibility = "team"): only that team's members and org
//   owners/admins see those.
//
//   A team's projects.team_apps row is its grant on the app: a role (viewer < operator < manager,
//   features in @zc8/types APP_FEATURES) and a scope (org | owned | assets | groups | items).
//
//   main view (no ?team=)   scope: the org. Role: admin for org owners/admins; else the best role
//                           among the caller's teams' org-wide grants; viewer otherwise.
//   team view (?team=slug)  scope: that team's grant. Role: the grant's (admin for owners/admins).
//                           Only the team's members and org owners/admins open it.
//
// Rows a team owns stay editable by its leads (team-rights.ts, D35), whatever the grant.
import { and, eq, inArray } from "drizzle-orm";
import { canDo, maxRole, parseGrantScope, roleRank, type AppRole, type AppSlug, type EffectiveRole, type GrantScope } from "@zc8/types";
import { ownerDb } from "../db/client";
import { deviceGroupDevices } from "../db/schema";
import { projects, teamApps } from "../db/projects/schema";
import { member } from "../db/auth/schema";
import type { Access } from "./guard";
import { teamRights, type TeamRights } from "./team-rights";

export type Grant = { teamId: string; teamSlug: string; app: string; role: AppRole; scope: GrantScope; label: string | null };

// A device as the scope test needs it; chain = its asset and every ancestor (self first).
export type DeviceLike = { id: string; team_id: string | null; visibility: string };

// What a list of devices is filtered by (null = nothing hidden). key identifies the filter for caches.
export type DeviceScope = { key: string; sees: (d: DeviceLike, chain?: readonly string[]) => boolean };

export type AppView = DeviceScope & {
  app: AppSlug;
  orgId: string;
  orgSlug: string;
  userId: string | null;
  orgAdmin: boolean;
  rights: TeamRights;
  team: { id: string; slug: string } | null;
  role: EffectiveRole;
  scope: GrantScope;
  grants: Grant[]; // the caller's teams' grants on this app
  can: (feature: string) => boolean;
  // Items (test benches, ...) an "items"/"owned" scope allows; null = every item.
  allowsItem: (item: { id: string; teamId: string | null }) => boolean;
};

export type Denied = { status: number; error: string };

// Grants of an org's teams on one app (all teams, or just these).
export async function teamGrants(orgId: string, app: string, teamIds?: Iterable<string>): Promise<Grant[]> {
  const ids = teamIds ? [...teamIds] : null;
  if (ids && !ids.length) return [];
  const rows = await ownerDb
    .select({ teamId: teamApps.teamId, teamSlug: projects.slug, role: teamApps.role, scope: teamApps.scope, label: teamApps.label })
    .from(teamApps)
    .innerJoin(projects, eq(projects.id, teamApps.teamId))
    .where(and(eq(projects.organizationId, orgId), eq(teamApps.appSlug, app), ...(ids ? [inArray(teamApps.teamId, ids)] : [])));
  return rows.map((r) => ({ ...r, app, scope: parseGrantScope(r.scope) }));
}

const scopeKey = (s: GrantScope) => ("ids" in s ? `${s.kind}:${[...s.ids].sort().join(",")}` : s.kind);

// The device filter for a viewer who is in `member` teams (orgAdmin: sees restricted devices too)
// looking through `scope` (team = the team an "owned" scope means).
export async function deviceScope(o: { orgAdmin: boolean; member: ReadonlySet<string>; scope: GrantScope; teamId: string | null }): Promise<DeviceScope> {
  const { scope } = o;
  const groupDevices =
    scope.kind === "groups" && scope.ids.length
      ? new Set((await ownerDb.select({ id: deviceGroupDevices.device_id }).from(deviceGroupDevices).where(inArray(deviceGroupDevices.device_group_id, scope.ids))).map((r) => r.id))
      : new Set<string>();
  const assetIds = new Set(scope.kind === "assets" ? scope.ids : []);
  const visible = (d: DeviceLike) => d.visibility !== "team" || o.orgAdmin || (!!d.team_id && o.member.has(d.team_id));
  const inScope = (d: DeviceLike, chain?: readonly string[]) => {
    switch (scope.kind) {
      case "org":
      case "items":
        return true;
      case "owned":
        return !!o.teamId && d.team_id === o.teamId;
      case "assets":
        return !!chain?.some((a) => assetIds.has(a));
      case "groups":
        return groupDevices.has(d.id);
    }
  };
  return {
    key: `${o.orgAdmin ? "*" : [...o.member].sort().join(".")}|${o.teamId ?? "-"}|${scopeKey(scope)}`,
    sees: (d, chain) => visible(d) && inScope(d, chain),
  };
}

// The view a display (no user) shows for a team's slice of an app: that team's grant, seeing what
// that team's members would. null team = the org's main view with no restricted devices.
export async function teamDeviceScope(orgId: string, app: string, teamId: string | null): Promise<DeviceScope> {
  if (!teamId) return deviceScope({ orgAdmin: false, member: new Set(), scope: { kind: "org" }, teamId: null });
  const [g] = await teamGrants(orgId, app, [teamId]);
  return deviceScope({ orgAdmin: false, member: new Set([teamId]), scope: g?.scope ?? { kind: "owned" }, teamId });
}

// What a user sees org-wide when no request carries them (a scheduled report runs as its author):
// devices restricted to teams they're not in stay out. Unknown or departed author = nobody's teams.
export async function userDeviceScope(orgId: string, userId: string | null): Promise<DeviceScope> {
  if (!userId) return deviceScope({ orgAdmin: false, member: new Set(), scope: { kind: "org" }, teamId: null });
  const [m] = await ownerDb.select({ role: member.role }).from(member).where(and(eq(member.organizationId, orgId), eq(member.userId, userId)));
  if (!m) return deviceScope({ orgAdmin: false, member: new Set(), scope: { kind: "org" }, teamId: null });
  const r = await teamRights({ kind: "user", userId, orgId, orgSlug: "", role: m.role });
  return deviceScope({ orgAdmin: r.orgAdmin, member: r.member, scope: { kind: "org" }, teamId: null });
}

export async function appView(access: Access, app: AppSlug, teamSlug?: string): Promise<AppView | Denied> {
  if (access.kind === "service") return { status: 400, error: "this app is per user/org" };
  const rights = await teamRights(access);
  const grants = await teamGrants(access.orgId, app, rights.member);
  let team: AppView["team"] = null;
  let role: EffectiveRole;
  let scope: GrantScope = { kind: "org" };
  if (teamSlug) {
    // Any team's grant for org admins; members only their own teams'.
    const [g] = rights.orgAdmin ? (await teamGrants(access.orgId, app)).filter((x) => x.teamSlug === teamSlug) : grants.filter((x) => x.teamSlug === teamSlug);
    if (!g) return { status: 404, error: "not found" };
    team = { id: g.teamId, slug: g.teamSlug };
    role = rights.orgAdmin ? "admin" : g.role;
    scope = g.scope;
  } else {
    role = rights.orgAdmin ? "admin" : (grants.filter((g) => g.scope.kind === "org").reduce<EffectiveRole | null>((best, g) => maxRole(best, g.role), null) ?? "viewer");
  }
  const ds = await deviceScope({ orgAdmin: rights.orgAdmin, member: rights.member, scope, teamId: team?.id ?? null });
  const itemIds = new Set(scope.kind === "items" ? scope.ids : []);
  return {
    ...ds,
    key: `${app}|${ds.key}`,
    app,
    orgId: access.orgId,
    orgSlug: access.orgSlug,
    userId: access.userId,
    orgAdmin: rights.orgAdmin,
    rights,
    team,
    role,
    scope,
    grants,
    can: (feature) => canDo(app, role, feature),
    allowsItem: (item) => (scope.kind === "items" ? itemIds.has(item.id) : scope.kind === "owned" ? item.teamId === team?.id : true),
  };
}

export const isDeniedView = (v: AppView | Denied): v is Denied => "error" in v;

// ── App items (D43): rows an app keeps per org (test benches, production lines, WebLab rigs,
// cameras), each usually run by a team (team_id; null = the org's). Every app user sees every item
// in the main view (a team view: its grant's); per item:
//   manage  -- org owners/admins, the owning team's leads, teams granted "manager" over it
//   operate -- also the owning team's members and teams granted "operator" over it
//              (runs, control, commands, playing a stream...)
const covers = (g: Grant, item: { id: string; teamId: string | null }, need: AppRole) =>
  roleRank(g.role) >= roleRank(need) && (g.scope.kind === "org" || (g.scope.kind === "owned" && item.teamId === g.teamId) || (g.scope.kind === "items" && g.scope.ids.includes(item.id)));

export function itemRights(v: AppView, item: { id: string; teamId: string | null }) {
  const manage = v.orgAdmin || (!!item.teamId && v.rights.lead.has(item.teamId)) || v.grants.some((g) => covers(g, item, "manager"));
  const operate = manage || (!!item.teamId && v.rights.member.has(item.teamId)) || v.grants.some((g) => covers(g, item, "operator"));
  return { manage, operate };
}

// An item restricted to its team (a camera or a WebLab rig with visibility/audience "team") -- the
// same rule as a restricted device: only that team's members and org owners/admins see it.
export const seesRestricted = (v: AppView, item: { teamId: string | null }) => v.orgAdmin || (!!item.teamId && v.rights.member.has(item.teamId));

// Teams the caller may make own a new item (org = may leave it to the org: owners/admins and
// org-wide managers).
export function ownerChoices(v: AppView) {
  const teams = new Set<string>(v.orgAdmin ? [] : [...v.rights.lead]);
  for (const g of v.grants) if (roleRank(g.role) >= roleRank("manager")) teams.add(g.teamId);
  return { teams, org: v.orgAdmin || v.grants.some((g) => g.role === "manager" && g.scope.kind === "org") };
}
export const mayOwn = (v: AppView, teamId: string | null) => (v.orgAdmin ? true : teamId ? ownerChoices(v).teams.has(teamId) : ownerChoices(v).org);
// The owner of a new item: the asked one, else the open team view's team, else the org.
export const ownerFor = (v: AppView, asked: string | null | undefined) => (asked !== undefined ? asked : (v.team?.id ?? null));
