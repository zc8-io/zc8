// Extra layers for the sensor map (DECISIONS.md D28) -- needs the `maps` app:
//   GET /api/orgs/:org/map/cameras   cameras the caller may watch (D43: every camera open to the org;
//                                    a team-restricted one only for its team and org owners/admins),
//                                    with their map position and whether the caller may move them
// Cameras are moved through the Cameras API (PATCH /api/orgs/:org/tvs/:id {lat,lng}).
import { Elysia, t } from "elysia";
import { asc, eq } from "drizzle-orm";
import { db } from "../db/client";
import { projects } from "../db/projects/schema";
import { streams } from "../db/tv/schema";
import { isDenied, resolveAccess } from "../access/guard";
import { appView, isDeniedView, itemRights, seesRestricted } from "../access/app-view";

export const mapLayerRoutes = new Elysia().get(
  "/api/orgs/:org/map/cameras",
  async ({ request, set, params }) => {
    const a = await resolveAccess(request, ["maps"], { orgParam: "org" }, { org: params.org });
    if (isDenied(a)) {
      set.status = a.status;
      return { error: a.error };
    }
    const v = await appView(a, "tvs");
    if (isDeniedView(v)) {
      set.status = v.status;
      return { error: v.error };
    }
    const rows = (await db.select().from(streams).where(eq(streams.organizationId, v.orgId)).orderBy(asc(streams.sort), asc(streams.name))).filter((c) => c.enabled && (c.visibility !== "team" || seesRestricted(v, c)));
    if (!rows.length) return [];
    const slugOf = new Map((await db.select({ id: projects.id, slug: projects.slug }).from(projects).where(eq(projects.organizationId, v.orgId))).map((p) => [p.id, p.slug]));
    return rows.map(({ sourceEnc: _s, ...c }) => ({ ...c, team: c.teamId ? (slugOf.get(c.teamId) ?? null) : null, canManage: itemRights(v, c).manage }));
  },
  { params: t.Object({ org: t.String() }), detail: { summary: "Cameras for the sensor map", tags: ["maps"] } },
);
