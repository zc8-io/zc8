import { createFileRoute } from "@tanstack/react-router";
import { WorkspaceTabs } from "@/components/WorkspaceTabs";
import { requireApp } from "@/lib/require-app";
import { TeamSliceContext, validateTeamSearch, type TeamSearch } from "@/lib/team-search";
import { WaterCenter } from "@/features/water/WaterCenter";
import { WATER_TABS, type WaterTab } from "@/lib/water";
import { t } from "@/i18n";

// Water Center (DECISIONS.md D24).
export const Route = createFileRoute("/$org/water")({
  // ?team={slug}: a team's instance (DECISIONS.md D35) -- only that team's devices.
  validateSearch: (search: Record<string, unknown>): TeamSearch & { tab?: WaterTab } => ({
    ...validateTeamSearch(search),
    tab: WATER_TABS.includes(search.tab as WaterTab) ? (search.tab as WaterTab) : undefined,
  }),
  beforeLoad: (ctx) => requireApp(ctx, "water"),
  component: function WaterRoute() {
    const { org } = Route.useParams();
    const { tab, team } = Route.useSearch();
    return (
      <TeamSliceContext.Provider value={team}>
        <WorkspaceTabs org={org} workspace="utilities" current="water" />
        <WaterCenter org={org} tab={tab} />
      </TeamSliceContext.Provider>
    );
  },
  head: () => ({ meta: [{ title: `${t("apps.water")} | zc8` }] }),
});
