import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { BellPlus, FileText, Globe, Users } from "lucide-react";
import type { AppSlug, GrantScope } from "@zc8/types";
import { appViewQuery } from "@/lib/app-view";
import { meContextQuery } from "@/lib/me-context";
import { t } from "@/i18n";

// The bar under an org app's title (DECISIONS.md D43): the org's one app, seen either org-wide or
// through a team's grant (?team=). Shows which view is open, what it covers and the caller's role
// there, switches between the views the caller has, and offers the related apps (alerts, reports)
// already filled with this view's devices when the role allows them.
export function TeamViewBar({ org, app, team, devices, reportTemplate }: { org: string; app: AppSlug; team?: string; devices?: string[]; reportTemplate?: "energy" | "water" | "data" }) {
  const { data: me } = useQuery(meContextQuery);
  const { data: view } = useQuery(appViewQuery(org, app, team));
  const myOrg = me?.orgs.find((o) => o.slug === org);
  if (!myOrg || !view) return null;
  const teamName = (slug: string) => myOrg.teams.find((tm) => tm.slug === slug)?.name ?? slug;
  // Teams of mine with a grant on this app: each has its own view.
  const myViews = myOrg.teams.filter((tm) => tm.isMember && tm.instances.some((i) => i.app === app));
  // Devices are passed on only when the view is narrower than the org (the org is the default there).
  const scoped = view.scope.kind !== "org" && devices?.length ? devices.slice(0, 150).join(",") : undefined;
  const canAlerts = view.features.alerts && myOrg.apps.includes("alerts");
  const canReports = view.features.reports && myOrg.apps.includes("reports");
  if (!team && !myViews.length && !canAlerts && !canReports) return null;

  return (
    <div className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-card px-3 py-2 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        {team ? (
          <>
            <span className="inline-flex items-center gap-1.5 font-medium">
              <Users className="size-4 text-primary" /> {t("teamView.of", { team: teamName(team) })}
            </span>
            <span className="text-muted-foreground">
              {scopeText(view.scope, teamName(team))} · {t(`teamView.role.${view.role}`)}
            </span>
            <Link to="." search={(s: Record<string, unknown>) => ({ ...s, team: undefined })} className="inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-xs hover:bg-muted">
              <Globe className="size-3.5" /> {t("teamView.orgView")}
            </Link>
          </>
        ) : (
          <>
            <span className="inline-flex items-center gap-1.5 font-medium">
              <Globe className="size-4 text-primary" /> {t("teamView.orgWide")}
            </span>
            <span className="text-muted-foreground">{t(`teamView.role.${view.role}`)}</span>
            {myViews.map((tm) => (
              <Link key={tm.slug} to="." search={(s: Record<string, unknown>) => ({ ...s, team: tm.slug })} className="inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-xs hover:bg-muted">
                <Users className="size-3.5" /> {tm.name}
              </Link>
            ))}
          </>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {canAlerts && (
          <Link to="/$org/alerts" params={{ org }} search={{ tab: "rules", devices: scoped ?? (devices?.length ? devices.slice(0, 150).join(",") : undefined) }} className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs font-medium hover:bg-muted">
            <BellPlus className="size-3.5" /> {t("teamView.createAlert")}
          </Link>
        )}
        {canReports && (
          <Link to="/$org/reports" params={{ org }} search={{ template: reportTemplate, devices: scoped }} className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs font-medium hover:bg-muted">
            <FileText className="size-3.5" /> {t("teamView.report")}
          </Link>
        )}
      </div>
    </div>
  );
}

function scopeText(s: GrantScope, team: string): string {
  switch (s.kind) {
    case "org":
      return t("teamView.scope.org");
    case "owned":
      return t("teamView.scope.owned", { team });
    case "assets":
      return t("teamView.scope.assets", { n: s.ids.length });
    case "groups":
      return t("teamView.scope.groups", { n: s.ids.length });
    case "items":
      return t("teamView.scope.items", { n: s.ids.length });
  }
}
