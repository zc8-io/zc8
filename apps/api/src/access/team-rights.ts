// Team-level rights inside an org (DECISIONS.md D35), shared by every route that edits team-owned
// rows (assets, Industry Process lines, test benches). What a team sees in an org app is its grant
// (src/access/app-view.ts, DECISIONS.md D43):
//
//   org owner/admin       -- edits everything in the org, sees every slice
//   team lead (auth.team_member.role = "lead") -- edits that team's rows
//   team member           -- views that team's rows, edits nothing
//
// Team membership is Better Auth data (not tenant rows), read with the owner pool filtered by user.
import { and, eq, inArray } from "drizzle-orm";
import { ownerDb } from "../db/client";
import { teamMember } from "../db/auth/schema";
import { projects, teamApps } from "../db/projects/schema";
import type { Access } from "./guard";

export type TeamRights = {
  service: boolean;
  orgAdmin: boolean;
  member: Set<string>; // team ids the user belongs to
  lead: Set<string>; // team ids the user leads
};

export async function teamRights(access: Access): Promise<TeamRights> {
  if (access.kind === "service") return { service: true, orgAdmin: true, member: new Set(), lead: new Set() };
  const orgAdmin = access.role === "owner" || access.role === "admin";
  const rows = await ownerDb
    .select({ teamId: teamMember.teamId, role: teamMember.role })
    .from(teamMember)
    .innerJoin(projects, eq(projects.id, teamMember.teamId))
    .where(and(eq(teamMember.userId, access.userId), eq(projects.organizationId, access.orgId)));
  return {
    service: false,
    orgAdmin,
    member: new Set(rows.map((r) => r.teamId)),
    lead: new Set(rows.filter((r) => r.role === "lead").map((r) => r.teamId)),
  };
}

// May edit a row owned by `teamId` (null = org-owned).
export const canEditTeamRow = (r: TeamRights, teamId: string | null | undefined) => r.orgAdmin || (!!teamId && r.lead.has(teamId));
