// Who runs Smart Buildings (DECISIONS.md D42, now on the teams' grants, D43), on top of the team
// rights every org app shares (D35):
//
//   org owner/admin                  -- everything
//   lead of a space's owning team    -- that space (assets.team_id), as before
//   member of a team whose buildings grant (projects.team_apps) is
//     manager                        -- "admin": places, plans, devices, computers and the schedule
//     operator                       -- "bookings": the schedule only
//                                       within the grant's scope: the whole org, or the subtrees of
//                                       its assets (buildings). Several teams may share it.
//   any app user                     -- views everything; books rooms whose booking mode allows it
//
// Who is an "app user" is the app's own access rule (src/access/apps.ts): a team that uses the app,
// or every org member when the org opened it ({ audience: "org" } on projects.org_apps) -- so
// students don't need a "students" team just to search software or book a room.
import type { AppRole, GrantScope } from "@zc8/types";
import { teamGrants } from "../access/app-view";

export const MANAGER_ROLES = ["admin", "bookings"] as const;
export type ManagerRole = (typeof MANAGER_ROLES)[number];
export type Mgr = { role: ManagerRole; scopeId: string | null };

export const managerRole = (r: AppRole): ManagerRole | null => (r === "manager" ? "admin" : r === "operator" ? "bookings" : null);
export const grantRole = (r: ManagerRole): AppRole => (r === "admin" ? "manager" : "operator");

// One Mgr per building of a grant (scopeId null = the whole org); viewers manage nothing.
export function grantToMgr(g: { role: AppRole; scope: GrantScope }): Mgr[] {
  const role = managerRole(g.role);
  if (!role) return [];
  if (g.scope.kind === "assets") return g.scope.ids.map((scopeId) => ({ role, scopeId }));
  return g.scope.kind === "org" ? [{ role, scopeId: null }] : [];
}

export async function managerRows(orgId: string, teamIds: Iterable<string>): Promise<Mgr[]> {
  return (await teamGrants(orgId, "buildings", teamIds)).flatMap(grantToMgr);
}

// The space and its ancestors (self first). parentOf: every space's parent.
export function chain(parentOf: Map<string, string | null>, id: string): string[] {
  const out: string[] = [];
  for (let cur: string | null | undefined = id, i = 0; cur && i < 12; cur = parentOf.get(cur), i++) out.push(cur);
  return out;
}

// May this caller act as `need` on a space whose ancestor chain is `ids` (self first)?
// "admin" covers "bookings".
export function manages(r: { orgAdmin: boolean; mgr: Mgr[] }, ids: string[], need: ManagerRole): boolean {
  if (r.orgAdmin) return true;
  return r.mgr.some((m) => (need === "bookings" || m.role === "admin") && (m.scopeId === null || ids.includes(m.scopeId)));
}

// Manages anything at all (shows the management UI).
export const managesAny = (r: { orgAdmin: boolean; mgr: Mgr[] }, need: ManagerRole) => r.orgAdmin || r.mgr.some((m) => need === "bookings" || m.role === "admin");
