import { createFileRoute, Link, redirect } from "@tanstack/react-router";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { ArrowLeft, Users } from "lucide-react";
import { meContextQuery } from "@/lib/me-context";
import { publicOrgPageQuery } from "@/lib/public-content";
import { PageHeader } from "@/components/home/AppGrid";
import { LinkTile, Notice, TileSection } from "@/components/home/Tiles";
import { t } from "@/i18n";

// /{org}/teams -- the org's teams, for signed-in people (visitors don't see teams): the user's own teams first.
export const Route = createFileRoute("/$org/teams")({
  beforeLoad: async ({ context, location }) => {
    const me = await context.queryClient.ensureQueryData(meContextQuery);
    if (!me) throw redirect({ to: "/login", search: { redirect: location.href } });
  },
  loader: ({ context, params }) => context.queryClient.ensureQueryData(publicOrgPageQuery(params.org)),
  component: OrgTeams,
});

function OrgTeams() {
  const { org } = Route.useParams();
  const { data } = useSuspenseQuery(publicOrgPageQuery(org));
  const { data: me } = useQuery(meContextQuery);
  const mine = new Set(me?.orgs.find((o) => o.slug === org)?.teams.filter((tm) => tm.isMember).map((tm) => tm.slug) ?? []);
  const own = data.teams.filter((tm) => mine.has(tm.slug));
  const others = data.teams.filter((tm) => !mine.has(tm.slug));
  const tile = (tm: { slug: string; name: string; modules: string[] }) => (
    <LinkTile
      key={tm.slug}
      icon={Users}
      title={tm.name}
      subtitle={t("home.teamAppCount", { n: tm.modules.length })}
      to="/$org/$project"
      params={{ org, project: tm.slug }}
    />
  );
  return (
    <main className="mx-auto flex w-full max-w-4xl flex-col gap-8 p-6 md:p-10">
      <PageHeader
        back={
          <Link to="/$org" params={{ org }} className="inline-flex items-center gap-1 text-sm font-medium text-muted-foreground hover:text-foreground">
            <ArrowLeft className="size-4" /> {data.org.name}
          </Link>
        }
        title={t("home.teams")}
      />
      {data.teams.length === 0 && <Notice>{t("home.noTeams")}</Notice>}
      {own.length > 0 && <TileSection title={t("home.myTeams")} count={own.length}>{own.map(tile)}</TileSection>}
      {others.length > 0 && <TileSection title={own.length ? t("home.otherTeams") : t("home.teams")} count={others.length}>{others.map(tile)}</TileSection>}
    </main>
  );
}
