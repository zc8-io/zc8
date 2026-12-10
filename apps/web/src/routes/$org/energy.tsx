import { createFileRoute } from "@tanstack/react-router";
import { WorkspaceTabs } from "@/components/WorkspaceTabs";
import { requireApp } from "@/lib/require-app";
import { TeamSliceContext, validateTeamSearch, type TeamSearch } from "@/lib/team-search";
import { EnergyCenter } from "@/features/energy/EnergyCenter";
import { ENERGY_TABS, type EnergyTab } from "@/lib/energy";
import { t } from "@/i18n";

// Energy Center (DECISIONS.md D23).
export const Route = createFileRoute("/$org/energy")({
  // ?team={slug}: a team's instance (DECISIONS.md D35) -- only that team's devices.
  validateSearch: (search: Record<string, unknown>): TeamSearch & { tab?: EnergyTab } => ({
    ...validateTeamSearch(search),
    tab: ENERGY_TABS.includes(search.tab as EnergyTab) ? (search.tab as EnergyTab) : undefined,
  }),
  beforeLoad: (ctx) => requireApp(ctx, "energy"),
  component: function EnergyRoute() {
    const { org } = Route.useParams();
    const { tab, team } = Route.useSearch();
    return (
      <TeamSliceContext.Provider value={team}>
        <WorkspaceTabs org={org} workspace="utilities" current="energy" />
        <EnergyCenter org={org} tab={tab} />
      </TeamSliceContext.Provider>
    );
  },
  head: () => ({ meta: [{ title: `${t("apps.energy")} | zc8` }] }),
});
