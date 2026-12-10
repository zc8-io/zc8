import { createFileRoute } from "@tanstack/react-router";
import { requireOrgAdmin } from "@/lib/require-org-admin";
import { orgAdminQuery } from "@/lib/admin-api";
import { OrgAdmin } from "@/features/admin/OrgAdmin";
import { t } from "@/i18n";

// Org admin console: owners/admins of this org, or platform admins. Not an "app" in
// APP_CATALOG -- every tenant has it, gated by role instead of entitlement.
export const Route = createFileRoute("/$org/admin")({
  validateSearch: (s: Record<string, unknown>): { tab?: string } => (typeof s.tab === "string" ? { tab: s.tab } : {}),
  beforeLoad: (ctx) => requireOrgAdmin(ctx),
  loader: ({ context, params }) => context.queryClient.ensureQueryData(orgAdminQuery(params.org)),
  component: function OrgAdminRoute() {
    const { org } = Route.useParams();
    const { tab } = Route.useSearch();
    return <OrgAdmin org={org} initialTab={tab} />;
  },
  head: () => ({ meta: [{ title: `${t("nav.admin")} | zc8` }] }),
});
