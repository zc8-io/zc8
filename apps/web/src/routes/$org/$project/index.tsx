import { createFileRoute, Link, redirect } from "@tanstack/react-router";
import { useSuspenseQuery } from "@tanstack/react-query";
import { ArrowLeft, LayoutGrid } from "lucide-react";
import { publicTeamPageQuery } from "@/lib/public-content";
import { meContextQuery } from "@/lib/me-context";
import { PageHeader } from "@/components/home/AppGrid";
import { LinkTile, TileSection } from "@/components/home/Tiles";
import { PageBody, SiteLinks } from "@/components/home/Summary";
import { t } from "@/i18n";

// The team's own landing page, for signed-in people (visitors don't see teams) (zc8.example.com/{org}/{team}) -- tagline/body come from a
// Postgres row (apps/api/src/routes/public.ts), editable without a redeploy. Its apps are at
// /{org}/{team}/apps.
export const Route = createFileRoute("/$org/$project/")({
  beforeLoad: async ({ context, location }) => {
    const me = await context.queryClient.ensureQueryData(meContextQuery);
    if (!me) throw redirect({ to: "/login", search: { redirect: location.href } });
  },
  loader: ({ context, params }) => context.queryClient.ensureQueryData(publicTeamPageQuery(params.org, params.project)),
  component: ProjectHome,
});

function ProjectHome() {
  const { org, project } = Route.useParams();
  const { data } = useSuspenseQuery(publicTeamPageQuery(org, project));
  return (
    <main className="mx-auto flex w-full max-w-4xl flex-col gap-8 p-6 md:p-10">
      <PageHeader
        back={
          <Link to="/$org" params={{ org }} className="inline-flex items-center gap-1 text-sm font-medium text-muted-foreground hover:text-foreground">
            <ArrowLeft className="size-4" /> {data.org.name}
          </Link>
        }
        title={data.team.name}
      >
        <PageBody page={data.page} />
        <SiteLinks page={data.page} />
      </PageHeader>
      <TileSection title={t("home.explore")}>
        <LinkTile icon={LayoutGrid} title={t("home.apps")} subtitle={t("home.appCount", { n: data.team.modules.length })} to="/$org/$project/apps" params={{ org, project }} />
      </TileSection>
    </main>
  );
}
