import { createFileRoute } from "@tanstack/react-router";
import { requireApp } from "@/lib/require-app";
import { IrrigationApp, type IrrigationSearch } from "@/features/irrigation/IrrigationApp";
import { t } from "@/i18n";

// Irrigation (DECISIONS.md D51): ?team= = a team's view (its grant), ?site= one site, ?tab=, ?exp=.
const TABS = ["live", "edit", "experiments"] as const;
const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
export const Route = createFileRoute("/$org/irrigation")({
  validateSearch: (s: Record<string, unknown>): IrrigationSearch => ({
    team: str(s.team),
    site: str(s.site),
    tab: TABS.includes(s.tab as (typeof TABS)[number]) ? (s.tab as IrrigationSearch["tab"]) : undefined,
    exp: str(s.exp),
  }),
  beforeLoad: (ctx) => requireApp(ctx, "irrigation"),
  component: function IrrigationRoute() {
    const { org } = Route.useParams();
    return <IrrigationApp org={org} search={Route.useSearch()} />;
  },
  head: () => ({ meta: [{ title: `${t("apps.irrigation")} | zc8` }] }),
});
