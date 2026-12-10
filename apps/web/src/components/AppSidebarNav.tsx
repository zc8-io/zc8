import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import { BookOpen, Building2, ChevronRight, LayoutGrid, Monitor, Settings, Users } from "lucide-react";
import {
  Sidebar,
  SidebarContent,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
  SidebarSeparator,
  useSidebar,
} from "@/components/ui/sidebar";
import type { AppInstance } from "@zc8/types";
import { instanceUi, orgAppsUi } from "@/lib/apps";
import { meContextQuery } from "@/lib/me-context";
import { brandLogo, publicOrgPageQuery, publicOrgsQuery } from "@/lib/public-content";
import { locale, t } from "@/i18n";

// The org/team/app tree, YouTube-sidebar-style: a persistent icon-collapsible rail on larger
// screens (collapses to icons, never fully disappears -- see src/hooks/use-mobile.ts's
// breakpoint choice) and a full Sheet overlay (openable/closable) below that. State persists
// across visits via SidebarProvider's own cookie, so a returning user keeps whatever
// expanded/collapsed choice they left it in.
//
// Per org: its home, "Apps" -- an accordion of the org apps the user may open ("All apps" is the
// /{org}/apps launcher) -- and "Teams", an accordion of the org's teams, each with its own
// accordion of the apps it uses (each the team's view of the org's app: /{org}/{app}?team={slug}, D43); the team's name opens /{org}/{team}/apps for a signed-in viewer, its
// ("All teams" is /{org}/teams). Signed out: the org's home only, no teams.
type NavOrg = {
  slug: string;
  name: string;
  canAdmin?: boolean;
  apps: readonly string[];
  teams: { slug: string; name: string; apps: readonly string[]; instances: readonly AppInstance[] }[];
};

export function AppSidebarNav() {
  const { isMobile, setOpenMobile } = useSidebar();
  const pathname = useRouterState({ select: (st) => st.location.pathname });
  const meQuery = useQuery(meContextQuery);
  const me = meQuery.data;
  const orgsQuery = useQuery({ ...publicOrgsQuery, enabled: meQuery.isSuccess && !me });
  const publicOrgs = orgsQuery.data?.orgs ?? [];

  const isPlatformAdmin = me?.user.platformRole === "admin";
  // White-label (enterprise): inside an org whose plan allows it, its name/logo replace zc8's.
  const segment = pathname.split("/")[1] ?? "";
  const knownOrg = !!segment && (me ? me.orgs.some((o) => o.slug === segment) : publicOrgs.some((o) => o.slug === segment));
  const brand = useQuery({ ...publicOrgPageQuery(segment), enabled: knownOrg }).data?.brand ?? null;
  // The brand replaces the platform name "zc8" only; an organization keeps its own name.
  const brandName = brand?.name ?? "zc8";
  const logo = brandLogo(brand);
  const navOrgs: NavOrg[] = me
    ? me.orgs.map((o) => ({ ...o, canAdmin: isPlatformAdmin || o.role === "owner" || o.role === "admin" }))
    : publicOrgs.map((org) => ({
        slug: org.slug,
        name: org.name,
        apps: [],
        teams: [], // visitors don't see teams
      }));

  function closeOnMobile() {
    if (isMobile) setOpenMobile(false);
  }

  return (
    <Sidebar collapsible="icon">
      <SidebarHeader>
        <SidebarMenu>
          <SidebarMenuItem>
            {brand ? (
              <SidebarMenuButton
                tooltip={brandName}
                render={<Link to="/$org" params={{ org: segment }} onClick={closeOnMobile} />}
                className="text-base font-semibold"
              >
                {logo ? <img src={logo} alt="" className="size-5 shrink-0 object-contain" /> : <span className="text-lg leading-none">⬡</span>}
                <span className="truncate">{brandName}</span>
                <Version />
              </SidebarMenuButton>
            ) : (
              <SidebarMenuButton
                tooltip="zc8"
                render={<Link to="/" onClick={closeOnMobile} />}
                className="text-base font-semibold"
              >
                <span className="text-lg leading-none">⬡</span>
                <span>zc8</span>
                <Version />
              </SidebarMenuButton>
            )}
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarHeader>

      <SidebarContent>
        {navOrgs.map((org) => (
          <SidebarGroup key={org.slug}>
            <SidebarGroupLabel>{org.name}</SidebarGroupLabel>
            <SidebarGroupContent>
              <SidebarMenu>
                <SidebarMenuItem>
                  <SidebarMenuButton
                    tooltip={`${org.name} (${t("nav.home")})`}
                    render={<Link to="/$org" params={{ org: org.slug }} onClick={closeOnMobile} />}
                  >
                    <Monitor />
                    <span>{t("nav.home")}</span>
                  </SidebarMenuButton>
                </SidebarMenuItem>
                {me && <AppsAccordion org={org} pathname={pathname} onNavigate={closeOnMobile} />}
                {me && <TeamsAccordion org={org} pathname={pathname} signedIn onNavigate={closeOnMobile} />}
                {org.canAdmin && (
                  <SidebarMenuItem>
                    <SidebarMenuButton
                      tooltip={t("nav.admin")}
                      render={<Link to="/$org/admin" params={{ org: org.slug }} onClick={closeOnMobile} />}
                    >
                      <Settings />
                      <span>{t("nav.admin")}</span>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                )}
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>
        ))}

        {isPlatformAdmin && (
          <SidebarGroup>
            <SidebarGroupLabel>zc8</SidebarGroupLabel>
            <SidebarGroupContent>
              <SidebarMenu>
                <SidebarMenuItem>
                  <SidebarMenuButton tooltip={t("nav.platform")} render={<Link to="/admin" onClick={closeOnMobile} />}>
                    <Building2 />
                    <span>{t("nav.platform")}</span>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>
        )}

        <SidebarSeparator />

        {/* Public docs (apps/docs, D67): a static site on the same origin, not an SPA route -- a plain link. */}
        <SidebarGroup>
          <SidebarGroupContent>
            <SidebarMenu>
              <SidebarMenuItem>
                <SidebarMenuButton tooltip={t("nav.docs")} render={<a href={docsHref()} target="_blank" rel="noopener" />}>
                  <BookOpen />
                  <span>{t("nav.docs")}</span>
                </SidebarMenuButton>
              </SidebarMenuItem>
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
      </SidebarContent>
    </Sidebar>
  );
}

// The docs in the viewer's language (English is the docs' root, Portuguese under /docs/pt-br/).
const docsHref = () => (locale === "pt-BR" ? "/docs/pt-br/" : "/docs/");

// An accordion's open state: starts open, and opens again, whenever the current page is inside it
// (adjusting state during render, not in an effect).
function useAutoOpen(inside: boolean) {
  const [open, setOpen] = useState(inside);
  const [wasIn, setWasIn] = useState(inside);
  if (inside !== wasIn) {
    setWasIn(inside);
    if (inside) setOpen(true);
  }
  return [open, setOpen] as const;
}

// The org apps the user may open. With the rail collapsed to icons the button opens /{org}/apps.
function AppsAccordion({ org, pathname, onNavigate }: { org: NavOrg; pathname: string; onNavigate: () => void }) {
  const { state, isMobile } = useSidebar();
  const navigate = useNavigate();
  const apps = orgAppsUi(org.apps);
  // On a team's view of an org app (?team=) the team's entry is the active one, not the org's.
  const teamView = useRouterState({ select: (st) => (st.location.search as { team?: string }).team });
  const inApps = pathname === `/${org.slug}/apps` || (!teamView && apps.some((a) => pathname.startsWith(a.to.replace("$org", org.slug))));
  const [open, setOpen] = useAutoOpen(inApps);
  const railOnly = state === "collapsed" && !isMobile;
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        tooltip={t("nav.apps")}
        aria-expanded={railOnly ? undefined : open}
        isActive={railOnly && inApps}
        onClick={() => {
          if (railOnly) void navigate({ to: "/$org/apps", params: { org: org.slug } });
          else setOpen((o) => !o);
        }}
      >
        <LayoutGrid />
        <span>{t("nav.apps")}</span>
        <ChevronRight className={`ml-auto transition-transform ${open ? "rotate-90" : ""}`} />
      </SidebarMenuButton>
      {open && (
        <SidebarMenuSub>
          <SidebarMenuSubItem>
            <SidebarMenuSubButton isActive={pathname === `/${org.slug}/apps`} render={<Link to="/$org/apps" params={{ org: org.slug }} onClick={onNavigate} />}>
              <span className="text-muted-foreground">{t("nav.allApps")}</span>
            </SidebarMenuSubButton>
          </SidebarMenuSubItem>
          {apps.map((app) => {
            const Icon = app.icon;
            const href = app.to.replace("$org", org.slug);
            return (
              <SidebarMenuSubItem key={app.slug}>
                <SidebarMenuSubButton isActive={!teamView && (pathname === href || pathname.startsWith(`${href}/`))} render={<Link to={app.to} params={{ org: org.slug }} onClick={onNavigate} />}>
                  <Icon />
                  <span>{app.label}</span>
                </SidebarMenuSubButton>
              </SidebarMenuSubItem>
            );
          })}
        </SidebarMenuSub>
      )}
    </SidebarMenuItem>
  );
}

// The org's teams as a collapsible list. Opens by itself on a team's pages; with the rail collapsed
// to icons (no room for the list) the Teams button goes to /{org}/teams instead.
function TeamsAccordion({ org, pathname, signedIn, onNavigate }: { org: NavOrg; pathname: string; signedIn: boolean; onNavigate: () => void }) {
  const { state, isMobile } = useSidebar();
  const navigate = useNavigate();
  const teamView = useRouterState({ select: (st) => (st.location.search as { team?: string }).team });
  const inTeams =
    pathname === `/${org.slug}/teams` ||
    org.teams.some((tm) => pathname === `/${org.slug}/${tm.slug}` || pathname.startsWith(`/${org.slug}/${tm.slug}/`) || tm.slug === teamView);
  const [open, setOpen] = useAutoOpen(inTeams);
  const railOnly = state === "collapsed" && !isMobile;
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        tooltip={t("nav.teams")}
        aria-expanded={railOnly ? undefined : open}
        isActive={railOnly && inTeams}
        onClick={() => {
          if (railOnly) void navigate({ to: "/$org/teams", params: { org: org.slug } });
          else setOpen((o) => !o);
        }}
      >
        <Users />
        <span>{t("nav.teams")}</span>
        <ChevronRight className={`ml-auto transition-transform ${open ? "rotate-90" : ""}`} />
      </SidebarMenuButton>
      {open && (
        <SidebarMenuSub>
          <SidebarMenuSubItem>
            <SidebarMenuSubButton isActive={pathname === `/${org.slug}/teams`} render={<Link to="/$org/teams" params={{ org: org.slug }} onClick={onNavigate} />}>
              <span className="text-muted-foreground">{t("nav.allTeams")}</span>
            </SidebarMenuSubButton>
          </SidebarMenuSubItem>
          {org.teams.map((team) => (
            <TeamItem key={team.slug} org={org} team={team} pathname={pathname} signedIn={signedIn} onNavigate={onNavigate} />
          ))}
        </SidebarMenuSub>
      )}
    </SidebarMenuItem>
  );
}

// One team: its name (the team's apps page, or its public home signed out) and, signed in, a
// chevron that opens the apps it uses. Opens by itself on the team's pages.
function TeamItem({ org, team, pathname, signedIn, onNavigate }: { org: NavOrg; team: NavOrg["teams"][number]; pathname: string; signedIn: boolean; onNavigate: () => void }) {
  const base = `/${org.slug}/${team.slug}`;
  const search = useRouterState({ select: (st) => st.location.search as { team?: string } });
  const apps = team.instances
    .map((inst) => ({ inst, ui: instanceUi(inst) }))
    .filter((x): x is { inst: AppInstance; ui: NonNullable<ReturnType<typeof instanceUi>> } => !!x.ui)
    // only what this viewer may open (the org's apps they have)
    .filter(({ inst }) => org.apps.includes(inst.app));
  const hrefOf = (to: string) => to.replace("$org", org.slug);
  const isActiveApp = (inst: AppInstance, to: string) => {
    const href = hrefOf(to);
    const here = pathname === href || pathname.startsWith(`${href}/`);
    return here && search.team === team.slug;
  };
  const inTeam = pathname === base || pathname.startsWith(`${base}/`) || apps.some(({ inst, ui }) => isActiveApp(inst, ui.to));
  const [open, setOpen] = useAutoOpen(inTeam);
  return (
    <SidebarMenuSubItem>
      <div className="flex items-center">
        <SidebarMenuSubButton
          className="min-w-0 flex-1"
          isActive={pathname === base || pathname === `${base}/apps`}
          render={
            signedIn ? (
              <Link to="/$org/$project/apps" params={{ org: org.slug, project: team.slug }} onClick={onNavigate} />
            ) : (
              <Link to="/$org/$project" params={{ org: org.slug, project: team.slug }} onClick={onNavigate} />
            )
          }
        >
          <span>{team.name}</span>
        </SidebarMenuSubButton>
        {signedIn && apps.length > 0 && (
          <button
            type="button"
            onClick={() => setOpen((o) => !o)}
            aria-expanded={open}
            aria-label={t("nav.teamApps", { team: team.name })}
            className="flex size-7 shrink-0 items-center justify-center rounded-md text-sidebar-foreground/70 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
          >
            <ChevronRight className={`size-3.5 transition-transform ${open ? "rotate-90" : ""}`} />
          </button>
        )}
      </div>
      {signedIn && open && apps.length > 0 && (
        <SidebarMenuSub className="mr-0 pr-0">
          {apps.map(({ inst, ui }) => {
            const Icon = ui.icon;
            return (
              <SidebarMenuSubItem key={`${inst.scope}:${inst.app}`}>
                <SidebarMenuSubButton
                  size="sm"
                  isActive={isActiveApp(inst, ui.to)}
                  render={<Link to={ui.to} params={{ org: org.slug }} search={{ team: team.slug }} onClick={onNavigate} />}
                >
                  <Icon />
                  <span>{inst.label ?? ui.label}</span>
                </SidebarMenuSubButton>
              </SidebarMenuSubItem>
            );
          })}
        </SidebarMenuSub>
      )}
    </SidebarMenuSubItem>
  );
}

// D87: the version zc8 runs, next to the sidebar logo (also when white-labeled: it is zc8's software); hidden
// when the sidebar is collapsed to icons.
function Version() {
  return (
    <span className="ml-auto shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-semibold tabular-nums text-muted-foreground group-data-[collapsible=icon]:hidden" title={t("nav.version")}>
      v{__ZC8_VERSION__}
    </span>
  );
}
