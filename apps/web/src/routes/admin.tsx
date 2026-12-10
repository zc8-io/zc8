import { createFileRoute } from "@tanstack/react-router";
import { AppShell } from "@/components/AppShell";
import { Header } from "@/components/Header";
import { requirePlatformAdmin } from "@/lib/require-org-admin";
import { platformOrgsQuery } from "@/lib/admin-api";
import { PlatformAdmin } from "@/features/admin/PlatformAdmin";
import { t } from "@/i18n";

// Platform console (zc8 operators only).
export const Route = createFileRoute("/admin")({
  validateSearch: (s: Record<string, unknown>): { tab?: string } => (typeof s.tab === "string" ? { tab: s.tab } : {}),
  beforeLoad: (ctx) => requirePlatformAdmin(ctx),
  loader: ({ context }) => context.queryClient.ensureQueryData(platformOrgsQuery),
  component: function PlatformRoute() {
    const { tab } = Route.useSearch();
    return (
      <AppShell>
        <Header />
        <PlatformAdmin initialTab={tab} />
      </AppShell>
    );
  },
  head: () => ({ meta: [{ title: `${t("nav.platform")} | zc8` }] }),
});
