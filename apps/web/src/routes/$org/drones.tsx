import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { requireApp } from "@/lib/require-app";
import { DronesApp, type DronesSearch } from "@/features/drones/DronesApp";
import { t } from "@/i18n";

// Drones (DECISIONS.md D54): ?team= (a team's view), ?tab=, ?aircraft=, ?flight=, ?route=.
const TABS = ["live", "flights", "routes"] as const;
const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
export const Route = createFileRoute("/$org/drones")({
  validateSearch: (s: Record<string, unknown>): DronesSearch => ({
    team: str(s.team),
    tab: TABS.includes(s.tab as (typeof TABS)[number]) ? (s.tab as DronesSearch["tab"]) : undefined,
    aircraft: str(s.aircraft),
    flight: str(s.flight),
    route: str(s.route),
  }),
  beforeLoad: (ctx) => requireApp(ctx, "drones"),
  component: function DronesRoute() {
    const { org } = Route.useParams();
    const search = Route.useSearch();
    const nav = useNavigate();
    return <DronesApp org={org} search={search} go={(s) => void nav({ to: "/$org/drones", params: { org }, search: { ...search, ...s } })} />;
  },
  head: () => ({ meta: [{ title: `${t("apps.drones")} | zc8` }] }),
});
