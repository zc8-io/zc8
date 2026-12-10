import { createFileRoute } from "@tanstack/react-router";
import { requireApp } from "@/lib/require-app";
import { validateTeamSearch, type TeamSearch } from "@/lib/team-search";
import { TestBenchApp } from "@/features/testbench/TestBenchApp";
import { t } from "@/i18n";

// Engine Test Benches (DECISIONS.md D38; its own menu entry since D80), one org app since D43. ?team= = a team's view (its grant),
// ?bench={id}&run={id} pick what's shown.
export const Route = createFileRoute("/$org/testbench")({
  validateSearch: (s: Record<string, unknown>): TeamSearch & { bench?: string; run?: string } => ({
    ...validateTeamSearch(s),
    ...(typeof s.bench === "string" ? { bench: s.bench } : {}),
    ...(typeof s.run === "string" ? { run: s.run } : {}),
  }),
  beforeLoad: (ctx) => requireApp(ctx, "testbench"),
  component: function TestBenchRoute() {
    const { org } = Route.useParams();
    const { team, bench, run } = Route.useSearch();
    const navigate = Route.useNavigate();
    return (
      <>
        <TestBenchApp org={org} team={team} benchId={bench} runId={run} onSelect={(s) => void navigate({ search: (cur) => ({ ...cur, ...s }), replace: true })} />
      </>
    );
  },
  head: () => ({ meta: [{ title: `${t("apps.testbench")} | zc8` }] }),
});
