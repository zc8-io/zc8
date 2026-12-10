import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { requireApp } from "@/lib/require-app";
import { EvApp, type EvTab } from "@/features/ev/EvApp";
import { t } from "@/i18n";

// xEV Charging (DECISIONS.md D60): ?tab=charge|history|statement|manage.
const TABS: EvTab[] = ["charge", "history", "statement", "manage"];
export const Route = createFileRoute("/$org/ev")({
  validateSearch: (s: Record<string, unknown>): { tab?: EvTab } => (TABS.includes(s.tab as EvTab) ? { tab: s.tab as EvTab } : {}),
  beforeLoad: (ctx) => requireApp(ctx, "ev"),
  component: function EvRoute() {
    const { org } = Route.useParams();
    const { tab } = Route.useSearch();
    const nav = useNavigate();
    return <EvApp org={org} tab={tab ?? "charge"} go={(next) => void nav({ to: "/$org/ev", params: { org }, search: { tab: next } })} />;
  },
  head: () => ({ meta: [{ title: `${t("apps.ev")} | zc8` }] }),
});
