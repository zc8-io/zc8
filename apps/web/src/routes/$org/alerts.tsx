import { createFileRoute } from "@tanstack/react-router";
import { WorkspaceTabs } from "@/components/WorkspaceTabs";
import { requireApp } from "@/lib/require-app";
import { AlertsApp } from "@/features/alerts/AlertsApp";
import { ALERTS_TABS, type AlertsTab } from "@/lib/alerts";
import { t } from "@/i18n";

// Alerts app (DECISIONS.md D21): rules on live or stored data -> email + in-platform notifications.
export const Route = createFileRoute("/$org/alerts")({
  // ?devices=a,b,...: open a new rule limited to these devices (another app's team view, D43).
  validateSearch: (search: Record<string, unknown>): { tab?: AlertsTab; devices?: string } => ({
    tab: ALERTS_TABS.includes(search.tab as AlertsTab) ? (search.tab as AlertsTab) : undefined,
    devices: typeof search.devices === "string" && search.devices ? search.devices : undefined,
  }),
  beforeLoad: (ctx) => requireApp(ctx, "alerts"),
  component: function AlertsRoute() {
    const { org } = Route.useParams();
    const { tab, devices } = Route.useSearch();
    return (
      <>
        <WorkspaceTabs org={org} workspace="alerts-reports" current="alerts" />
        <AlertsApp org={org} tab={tab} only={devices?.split(",").filter(Boolean)} />
      </>
    );
  },
  head: () => ({ meta: [{ title: `${t("apps.alerts")} | zc8` }] }),
});
