import { createFileRoute, Outlet } from "@tanstack/react-router";
import { publicTeamPageQuery } from "@/lib/public-content";

// Sits between org and module -- a project (racing, iot, agro, ...) is a bounded
// sub-product within an org with its own member list and (eventually) its own set of enabled
// modules, modeled as a Better Auth team (see apps/api/src/db/projects/schema.ts). This level
// and its own index route are the team's own public home page; team-specific private modules
// (telemetry, live) nest one level down, each gating itself (see those routes' own
// `beforeLoad: requireApp`). Org-wide tools (maps, reports, registry, query) live at
// /$org directly instead, not here -- see apps/docs/src/content/docs/engineering/nats-changes.md-adjacent note in this commit:
// they operate on org-wide data (the whole asset/sensor registry, restaurant sensors), not
// anything scoped to one team, so nesting them under a specific project was the wrong level.
//
// The "zc8 / {org}" header + sign-in/out live one level up (src/routes/$org/route.tsx) --
// nothing to duplicate here.
//
// An unknown team 404s from this loader (publicTeamPageQuery throws notFound on the API's 404)
// -- replaced the old hardcoded KNOWN_PROJECTS allowlist with the real projects row.
export const Route = createFileRoute("/$org/$project")({
  loader: ({ context, params }) => context.queryClient.ensureQueryData(publicTeamPageQuery(params.org, params.project)),
  component: () => <Outlet />,
});
