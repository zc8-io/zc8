import { createFileRoute } from "@tanstack/react-router";
import { requireApp } from "@/lib/require-app";
import { kioskOverviewQuery } from "@/lib/admin-api";
import { t } from "@/i18n";
import { KioskAdmin } from "@/features/kiosk/KioskAdmin";
import { validateTeamSearch, type TeamSearch } from "@/lib/team-search";

// The Kiosk app (D75; was Displays, then TVs at /$org/tvs): kiozc-agent players, their screens, dashboards and playlists -- org-scoped (an org's screens, dashboards and playlists), opened by anyone the
// app is enabled for -- not only org admins (DECISIONS.md D9-D11).
export const Route = createFileRoute("/$org/kiosk")({
  // ?pair=123456: arriving from a player's pairing QR (/pair/{code})
  validateSearch: (s: Record<string, unknown>): TeamSearch & { pair?: string } => ({ ...validateTeamSearch(s), pair: typeof s.pair === "string" && /^\d{6}$/.test(s.pair) ? s.pair : undefined }),
  beforeLoad: (ctx) => requireApp(ctx, "kiosk"),
  loader: ({ context, params }) => context.queryClient.ensureQueryData(kioskOverviewQuery(params.org)),
  component: function DisplaysRoute() {
    const { org } = Route.useParams();
    const { pair } = Route.useSearch();
    return <KioskAdmin org={org} pair={pair} />;
  },
  head: () => ({ meta: [{ title: `${t("apps.kiosk")} | zc8` }] }),
});
