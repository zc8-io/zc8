import { createFileRoute } from "@tanstack/react-router";
import { requireApp } from "@/lib/require-app";
import { SreApp } from "@/features/sre/SreApp";
import { t } from "@/i18n";

// SRE (DECISIONS.md D56): what is up, down, failing or waiting. Org owners/admins (the API checks).
export const Route = createFileRoute("/$org/sre")({
  beforeLoad: (ctx) => requireApp(ctx, "sre"),
  component: function SreRoute() {
    const { org } = Route.useParams();
    return <SreApp org={org} />;
  },
  head: () => ({ meta: [{ title: `${t("apps.sre")} | zc8` }] }),
});
