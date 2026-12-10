import { createFileRoute } from "@tanstack/react-router";
import { WorkspaceTabs } from "@/components/WorkspaceTabs";
import { requireApp } from "@/lib/require-app";
import { validateTeamSearch } from "@/lib/team-search";
import { RaceAnalysis } from "@/features/race/RaceAnalysis";
import { t } from "@/i18n";

// Race analysis (DECISIONS.md D26), one org app since D43 (?team= = a team's view).
export const Route = createFileRoute("/$org/race")({
  validateSearch: validateTeamSearch,
  beforeLoad: (ctx) => requireApp(ctx, "race"),
  component: function RaceRoute() {
    const { org } = Route.useParams();
    return (
      <>
        <WorkspaceTabs org={org} workspace="vehicle" current="race" />
        <RaceAnalysis org={org} />
      </>
    );
  },
  head: () => ({ meta: [{ title: `${t("apps.race")} | zc8` }] }),
});
