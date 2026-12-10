import { createFileRoute } from "@tanstack/react-router";
import { requireApp } from "@/lib/require-app";
import { validateTeamSearch } from "@/lib/team-search";
import { TvWall } from "@/features/tvs/TvWall";
import { t } from "@/i18n";

// TVs (D75; was Cameras, D27): every zctv-agent stream; one org app since D43, ?team= = a team's view (its grant).
export const Route = createFileRoute("/$org/tvs")({
  validateSearch: validateTeamSearch,
  beforeLoad: (ctx) => requireApp(ctx, "tvs"),
  component: function CamerasRoute() {
    const { org } = Route.useParams();
    const { team } = Route.useSearch();
    return <TvWall org={org} team={team} />;
  },
  head: () => ({ meta: [{ title: `${t("apps.tvs")} | zc8` }] }),
});
