import { createFileRoute } from "@tanstack/react-router";
import { t } from "@/i18n";

// PLACEHOLDER: reserves the namespace for user-created (tier-1, configuration-only) apps --
// each one a stored { id, projectId, ownerId, slug, spec: jsonb, visibility, version } row
// rendered by a generic block-based engine (chart/map/table bound to data the viewer's own
// project can access), not deployed code. Project-scoped (not org-scoped) now that projects
// exist: a custom app built by a racing member composes racing's own data, not every
// project IMT runs. Namespaced under /apps/ so a user-chosen slug only ever needs to be unique
// within its own project's apps -- it never contends with the developer-controlled module slugs
// (telemetry, maps, reports, ...) living directly under /$org/$project/.
// No backend for this exists yet; this route exists only to hold the shape.
export const Route = createFileRoute("/$org/$project/apps/$slug")({
  component: CustomAppPlaceholder,
});

function CustomAppPlaceholder() {
  const { slug } = Route.useParams();
  return (
    <main className="mx-auto flex min-h-screen max-w-xl flex-col items-center justify-center gap-2 p-8 text-center">
      <p className="text-4xl">🧩</p>
      <h1 className="text-xl font-semibold">{t("home.customAppsSoon")}</h1>
      <p className="text-sm text-muted-foreground">{t("home.customAppMissing", { slug })}</p>
    </main>
  );
}
