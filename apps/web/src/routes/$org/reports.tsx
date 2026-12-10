import { createFileRoute } from "@tanstack/react-router";
import { WorkspaceTabs } from "@/components/WorkspaceTabs";
import { requireApp } from "@/lib/require-app";
import { validateTeamSearch, type TeamSearch } from "@/lib/team-search";
import { TEMPLATES, type Template } from "@/lib/reports";
import { ReportsApp } from "@/features/reports/ReportsApp";
import { t } from "@/i18n";

// Reports app (DECISIONS.md D22): server-rendered PDF reports over any selection of assets/devices/
// sensors -- download, email, or schedule. Org-level (reports span the tenant's data).
export const Route = createFileRoute("/$org/reports")({
  // ?template=&devices=a,b,...: a new report already filled in (another app's team view, D43).
  validateSearch: (search: Record<string, unknown>): TeamSearch & { template?: Template; devices?: string } => ({
    ...validateTeamSearch(search),
    template: TEMPLATES.includes(search.template as Template) ? (search.template as Template) : undefined,
    devices: typeof search.devices === "string" && search.devices ? search.devices : undefined,
  }),
  beforeLoad: (ctx) => requireApp(ctx, "reports"),
  component: function ReportsRoute() {
    const { org } = Route.useParams();
    const { template, devices } = Route.useSearch();
    const ids = devices?.split(",").filter(Boolean);
    return (
      <>
        <WorkspaceTabs org={org} workspace="alerts-reports" current="reports" />
        <ReportsApp key={`${template}|${devices}`} org={org} initial={template || ids ? { ...(template ? { template } : {}), ...(ids?.length ? { selection: { devices: ids } } : {}) } : undefined} />
      </>
    );
  },
  head: () => ({ meta: [{ title: `${t("apps.reports")} | zc8` }] }),
});
