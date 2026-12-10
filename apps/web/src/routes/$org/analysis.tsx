import { createFileRoute } from "@tanstack/react-router";
import { requireApp } from "@/lib/require-app";
import { AnalysisApp } from "@/features/analysis/AnalysisApp";
import { t } from "@/i18n";

// Data analysis (D89-D91): SQL over the org's data lake.
export const Route = createFileRoute("/$org/analysis")({
  beforeLoad: (ctx) => requireApp(ctx, "analysis"),
  // ?sql= pre-fills the editor (Devices › Query's "Open in Data analysis")
  validateSearch: (s: Record<string, unknown>): { sql?: string } => ({ sql: typeof s.sql === "string" ? s.sql.slice(0, 20_000) : undefined }),
  component: function AnalysisRoute() {
    const { org } = Route.useParams();
    const { sql } = Route.useSearch();
    return <AnalysisApp org={org} initialSql={sql} />;
  },
  head: () => ({ meta: [{ title: `${t("apps.analysis")} | zc8` }] }),
});
