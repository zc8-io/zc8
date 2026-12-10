import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { LayoutGrid, Users } from "lucide-react";
import { meContextQuery } from "@/lib/me-context";
import { publicOrgPageQuery } from "@/lib/public-content";
import { PageHeader } from "@/components/home/AppGrid";
import { LinkTile, Notice, TileSection } from "@/components/home/Tiles";
import { PageBody, SiteLinks, Stat, TeamCards } from "@/components/home/Summary";
import { brandLogo } from "@/lib/public-content";
import { t } from "@/i18n";

// The org's own public landing page (zc8.example.com/{org}) -- tagline/body come from a Postgres row
// (apps/api/src/routes/public.ts), editable without a redeploy. It only points onwards: the org's
// apps live at /{org}/apps (private) and its teams at /{org}/teams (public).
export const Route = createFileRoute("/$org/")({
  loader: ({ context, params }) => context.queryClient.ensureQueryData(publicOrgPageQuery(params.org)),
  component: Home,
});

function Home() {
  const { org } = Route.useParams();
  const { data } = useSuspenseQuery(publicOrgPageQuery(org));
  const { data: me } = useQuery(meContextQuery);
  const myOrg = me?.orgs.find((o) => o.slug === org);
  // Distinct apps the org's teams use (public: knowing a team has an app isn't sensitive).
  const publicApps = new Set(data.teams.flatMap((tm) => tm.modules)).size;
  const appCount = myOrg ? new Set([...myOrg.apps, ...myOrg.teams.flatMap((tm) => tm.instances.map((i) => i.app))]).size : undefined;

  return (
    <main className="mx-auto flex w-full max-w-4xl flex-col gap-8 p-6 md:p-10">
      <PageHeader title={data.org.name} logo={brandLogo(data.brand)}>
        <PageBody page={data.page} />
        <SiteLinks page={data.page} />
      </PageHeader>

      {/* Teams and their apps are for signed-in people; a visitor sees the page and shared links (the legacy /public/tv links are hidden for now; the pages still answer). */}
      {me && (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
          <Stat n={data.teams.length} label={t("home.teams")} />
          <Stat n={publicApps} label={t("home.appsInUse")} />
          {appCount !== undefined && <Stat n={appCount} label={t("home.yourApps")} />}
        </div>
      )}

      {me && (
        <TileSection title={t("home.explore")}>
          {myOrg ? (
            <LinkTile icon={LayoutGrid} title={t("home.apps")} subtitle={t("home.appCount", { n: appCount ?? 0 })} to="/$org/apps" params={{ org }} />
          ) : null}
          <LinkTile icon={Users} title={t("home.teams")} subtitle={t("home.teamCount", { n: data.teams.length })} to="/$org/teams" params={{ org }} />
        </TileSection>
      )}
      {!me && (
        <Notice>
          <Link to="/login" search={{ redirect: `/${org}/apps` }} className="font-medium text-primary hover:underline">
            {t("home.signInForApps")}
          </Link>
        </Notice>
      )}
      {me && !myOrg && <Notice>{t("home.notMember")}</Notice>}

      {data.teams.length > 0 && (
        <TileSection title={t("home.teams")} count={data.teams.length}>
          <div className="sm:col-span-2">
            <TeamCards org={org} teams={data.teams.slice(0, 9)} signedIn={!!myOrg} />
            {data.teams.length > 9 && (
              <Link to="/$org/teams" params={{ org }} className="mt-3 inline-block text-sm font-medium text-primary hover:underline">
                {t("home.allTeamsLink", { n: data.teams.length })}
              </Link>
            )}
          </div>
        </TileSection>
      )}

    </main>
  );
}
