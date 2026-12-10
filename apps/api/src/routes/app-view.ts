// The caller's view of an org app (DECISIONS.md D43; src/access/app-view.ts), for the web to show
// what this user may do there and what the view covers:
//   GET /api/orgs/:org/apps/:app/view?team=   { role, scope, team, features, grants }
import { Elysia, t } from "elysia";
import { APP_CATALOG, APP_FEATURES, isAppSlug } from "@zc8/types";
import { isDenied, resolveAccess } from "../access/guard";
import { appView, isDeniedView } from "../access/app-view";

export const appViewRoutes = new Elysia().get(
  "/api/orgs/:org/apps/:app/view",
  async ({ request, set, params, query }) => {
    if (!isAppSlug(params.app) || APP_CATALOG[params.app].scope !== "org") {
      set.status = 404;
      return { error: "not found" };
    }
    const a = await resolveAccess(request, [params.app], { orgParam: "org" }, { org: params.org });
    if (isDenied(a)) {
      set.status = a.status;
      return { error: a.error };
    }
    const v = await appView(a, params.app, query.team);
    if (isDeniedView(v)) {
      set.status = v.status;
      return { error: v.error };
    }
    const features = Object.fromEntries(Object.keys(APP_FEATURES[params.app] ?? { view: 1, manage: 1 }).map((f) => [f, v.can(f)]));
    return {
      role: v.role,
      scope: v.scope,
      team: v.team,
      features,
      grants: v.grants.map((g) => ({ teamSlug: g.teamSlug, role: g.role, scope: g.scope, label: g.label })),
    };
  },
  { params: t.Object({ org: t.String(), app: t.String() }), query: t.Object({ team: t.Optional(t.String({ maxLength: 80 })) }), detail: { summary: "The caller's role and scope in an org app", tags: ["apps"] } },
);
