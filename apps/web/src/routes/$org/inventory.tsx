import { createFileRoute } from "@tanstack/react-router";
import { useSuspenseQuery } from "@tanstack/react-query";
import { requireApp } from "@/lib/require-app";
import { validateTeamSearch, type TeamSearch } from "@/lib/team-search";
import { publicOrgPageQuery } from "@/lib/public-content";
import { InventoryApp, type InventoryTab } from "@/features/inventory/InventoryApp";
import { t } from "@/i18n";

// Inventory (DECISIONS.md D39; was Warehouse until D81). ?team= = a team's instance (only its stock), ?item= = an open item
// (what a scanned QR label lands on, via /w/{id}), ?tab=locations|settings.
const TABS: InventoryTab[] = ["items", "equipment", "locations", "settings"];
export const Route = createFileRoute("/$org/inventory")({
  validateSearch: (s: Record<string, unknown>): TeamSearch & { tab?: InventoryTab; item?: string } => ({
    ...validateTeamSearch(s),
    tab: TABS.includes(s.tab as InventoryTab) ? (s.tab as InventoryTab) : undefined,
    item: typeof s.item === "string" && /^[0-9a-f-]{36}$/i.test(s.item) ? s.item : undefined,
  }),
  beforeLoad: (ctx) => requireApp(ctx, "inventory"),
  component: function InventoryRoute() {
    const { org } = Route.useParams();
    const { tab, team, item } = Route.useSearch();
    const { data } = useSuspenseQuery(publicOrgPageQuery(org));
    return <InventoryApp org={org} orgName={data.org.name} team={team} tab={tab ?? "items"} itemId={item} />;
  },
  head: () => ({ meta: [{ title: `${t("apps.inventory")} | zc8` }] }),
});
