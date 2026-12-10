import { createFileRoute, Outlet } from "@tanstack/react-router";
import { useSuspenseQuery } from "@tanstack/react-query";
import { AppShell } from "@/components/AppShell";
import { Header } from "@/components/Header";
import { publicOrgPageQuery } from "@/lib/public-content";
import { setPlatformBrand } from "@/lib/brand";

// Every tenant-scoped page (telemetry, maps, safety, reports, registry, query, future admin/
// energy/apps) nests under this org-scoped parent. This level itself (and /$org/$project, one
// down) stays public -- the org/team's own white-labeled home page; every other page under an
// org is private (see each of those routes' own `beforeLoad: requireApp`).
//
// The header here (not duplicated at /$org/$project) is why sign-in/out and the "zc8 / {org}"
// breadcrumb show up on every page under this org, public or private, with one fetch (same
// publicOrgPageQuery cache /$org/index.tsx itself reads).
//
// An unknown org 404s from the loader itself (publicOrgPageQuery throws notFound on the API's
// 404) -- existence is public; *membership* only matters for the private apps below, each
// checked by its own requireApp against /api/me/context.
export const Route = createFileRoute("/$org")({
  // White label (D41): the brand name replaces "zc8" (never the org's own name) before any page renders.
  beforeLoad: async ({ context, params }) => {
    const page = await context.queryClient.ensureQueryData(publicOrgPageQuery(params.org)).catch(() => null);
    setPlatformBrand(page?.brand?.name ?? null);
  },
  loader: ({ context, params }) => context.queryClient.ensureQueryData(publicOrgPageQuery(params.org)),
  component: OrgShell,
});

function OrgShell() {
  const { org } = Route.useParams();
  const { data } = useSuspenseQuery(publicOrgPageQuery(org));

  return (
    <AppShell>
      <Header org={{ slug: org, name: data.org.name }} brand={data.brand} />
      <Outlet />
    </AppShell>
  );
}
