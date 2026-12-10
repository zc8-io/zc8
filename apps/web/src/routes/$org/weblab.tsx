import { createFileRoute } from "@tanstack/react-router";
import { requireApp } from "@/lib/require-app";
import { validateTeamSearch, type TeamSearch } from "@/lib/team-search";
import { WebLabApp } from "@/features/weblab/WebLabApp";
import { t } from "@/i18n";

// WebLab (DECISIONS.md D36), one org app since D43 -- remote experiments, one controller at a time;
// ?team= = a team's view (its grant).
// ?rig={id} picks the experiment (shareable inside the org).
export const Route = createFileRoute("/$org/weblab")({
  validateSearch: (s: Record<string, unknown>): TeamSearch & { rig?: string } => ({ ...validateTeamSearch(s), ...(typeof s.rig === "string" ? { rig: s.rig } : {}) }),
  beforeLoad: (ctx) => requireApp(ctx, "weblab"),
  component: function WebLabRoute() {
    const { org } = Route.useParams();
    const { team, rig } = Route.useSearch();
    const navigate = Route.useNavigate();
    return <WebLabApp org={org} team={team} rigId={rig} onSelect={(id) => void navigate({ search: (cur) => ({ ...cur, rig: id }), replace: true })} />;
  },
  head: () => ({ meta: [{ title: `${t("apps.weblab")} | zc8` }] }),
});
