import { createFileRoute, Link, redirect } from "@tanstack/react-router";
import { useSuspenseQuery } from "@tanstack/react-query";
import { ArrowLeft } from "lucide-react";
import { APP_BLURB, catalogUi, instanceUi, orgAppsUi } from "@/lib/apps";
import { meContextQuery } from "@/lib/me-context";
import { publicOrgPageQuery } from "@/lib/public-content";
import { AppGrid, PageHeader, type GridApp, type GridSection } from "@/components/home/AppGrid";
import { Notice } from "@/components/home/Tiles";
import { t } from "@/i18n";

// /{org}/apps -- every app this user may open in this org, in one place (the sidebar links here
// instead of listing each app): the org-wide apps, then each of the user's teams with the app
// instances it uses (org-scoped ones open as that team's slice, /{org}/{app}?team=, D19/D35).
// Private: needs a session; a non-member sees a notice, not the org's app list.
export const Route = createFileRoute("/$org/apps")({
  beforeLoad: async ({ context, location }) => {
    const me = await context.queryClient.ensureQueryData(meContextQuery);
    if (!me) throw redirect({ to: "/login", search: { redirect: location.href } });
  },
  component: OrgApps,
});

function OrgApps() {
  const { org } = Route.useParams();
  const { data } = useSuspenseQuery(publicOrgPageQuery(org));
  const { data: me } = useSuspenseQuery(meContextQuery);
  const myOrg = me?.orgs.find((o) => o.slug === org);
  const back = (
    <Link to="/$org" params={{ org }} className="inline-flex items-center gap-1 text-sm font-medium text-muted-foreground hover:text-foreground">
      <ArrowLeft className="size-4" /> {data.org.name}
    </Link>
  );
  if (!myOrg) {
    return (
      <main className="mx-auto flex w-full max-w-4xl flex-col gap-8 p-6 md:p-10">
        <PageHeader back={back} title={t("home.apps")} />
        <Notice>{t("home.notMember")}</Notice>
      </main>
    );
  }

  const sections: GridSection[] = [];
  const orgApps = orgAppsUi(myOrg.apps);
  if (orgApps.length)
    sections.push({
      title: t("home.orgApps"),
      apps: orgApps.map(({ slug, to, icon, label }) => ({ key: slug, icon, title: label, subtitle: APP_BLURB[slug], link: { to, params: { org } } })),
    });
  for (const team of myOrg.teams) {
    const apps: GridApp[] = [];
    const seen = new Set<string>();
    for (const inst of team.instances) {
      const ui = instanceUi(inst);
      if (!ui || seen.has(ui.to)) continue; // registry + query share one Devices entry
      seen.add(ui.to);
      const open = myOrg.apps.includes(inst.app);
      apps.push({
        key: inst.app,
        icon: ui.icon,
        title: inst.label ?? ui.label,
        subtitle: inst.label ? ui.label : APP_BLURB[inst.app],
        link: !open ? undefined : { to: ui.to, params: { org }, search: { team: team.slug } },
      });
    }
    if (apps.length) sections.push({ title: team.name, apps });
  }

  // Every other app zc8 has, so the whole catalog is visible here: why each one isn't open for you.
  const linked = new Set(sections.flatMap((s) => s.apps.filter((a) => a.link).map((a) => a.key)));
  const isAdmin = myOrg.role === "owner" || myOrg.role === "admin";
  // One entry per workspace (D59): a workspace is open when any of its apps is.
  const openGroups = new Set(orgApps.map((a) => a.group));
  const rest: GridApp[] = catalogUi()
    .filter((e) => !openGroups.has(e.group) && !e.slugs.some((sl) => linked.has(sl)))
    .map((e) => {
      const installed = e.slugs.some((sl) => myOrg.installed.includes(sl as never));
      const why = !installed ? (isAdmin ? t("home.whyNotInstalledAdmin") : t("home.whyNotInstalled")) : t("home.whyNoAccess");
      return { key: e.slug, icon: e.icon, title: e.label, subtitle: why };
    });
  if (rest.length) sections.push({ title: t("home.moreApps"), apps: rest });

  return (
    <main className="mx-auto flex w-full max-w-4xl flex-col gap-8 p-6 md:p-10">
      <PageHeader back={back} title={t("home.apps")}>
        <p className="mt-2 text-muted-foreground">{t("home.appsLead")}</p>
      </PageHeader>
      {sections.length ? <AppGrid sections={sections} /> : <Notice>{t("home.noApps")}</Notice>}
    </main>
  );
}
