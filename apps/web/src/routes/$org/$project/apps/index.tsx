import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { ArrowLeft } from "lucide-react";
import type { AppSlug } from "@zc8/types";
import { APP_BLURB, orgAppsUi } from "@/lib/apps";
import { meContextQuery } from "@/lib/me-context";
import { publicTeamPageQuery } from "@/lib/public-content";
import { AppGrid, PageHeader } from "@/components/home/AppGrid";
import { Notice } from "@/components/home/Tiles";
import { t } from "@/i18n";

// /{org}/{team}/apps -- the apps this team uses (each opens as the team's view of the org's app, D43). Like the team home it's public which apps a team
// uses (projects.team_apps); only the ones the signed-in viewer may open are links.
export const Route = createFileRoute("/$org/$project/apps/")({
  loader: ({ context, params }) => context.queryClient.ensureQueryData(publicTeamPageQuery(params.org, params.project)),
  component: TeamApps,
});

function TeamApps() {
  const { org, project } = Route.useParams();
  const { data } = useSuspenseQuery(publicTeamPageQuery(org, project));
  const { data: me } = useQuery(meContextQuery);
  const myOrg = me?.orgs.find((o) => o.slug === org);
  const myTeam = myOrg?.teams.find((tm) => tm.slug === project);
  const canOpen = (slug: AppSlug) => !!myOrg?.apps.includes(slug) || !!myTeam?.apps.includes(slug);
  const label = (slug: string, fallback: string) => myTeam?.instances.find((i) => i.app === slug)?.label ?? fallback;
  const apps = [
    ...orgAppsUi(data.team.modules).map(({ slug, to, icon, label: l }) => ({
      key: slug,
      icon,
      title: label(slug, l),
      subtitle: APP_BLURB[slug],
      link: canOpen(slug) ? { to, params: { org }, search: { team: project } } : undefined,
    })),
  ];
  return (
    <main className="mx-auto flex w-full max-w-4xl flex-col gap-8 p-6 md:p-10">
      <PageHeader
        back={
          <Link to="/$org/$project" params={{ org, project }} className="inline-flex items-center gap-1 text-sm font-medium text-muted-foreground hover:text-foreground">
            <ArrowLeft className="size-4" /> {data.team.name}
          </Link>
        }
        title={t("home.apps")}
      />
      {apps.length ? <AppGrid sections={[{ title: data.team.name, apps }]} /> : <Notice>{t("home.noTeamApps")}</Notice>}
      {!me && apps.length > 0 && (
        <Link to="/login" search={{ redirect: `/${org}/${project}/apps` }} className="text-sm font-medium text-primary hover:underline">
          {t("home.signInForApps")}
        </Link>
      )}
    </main>
  );
}
