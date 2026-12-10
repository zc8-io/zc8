import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { Home } from "lucide-react";
import { mapAssetsQuery } from "@/features/maps/map-assets";
import { MapDashboard } from "@/features/maps/MapDashboard";
import type { MapAsset } from "@zc8/assets/types";
import { runtimeConfigQuery } from "@/lib/config";
import { requireApp } from "@/lib/require-app";
import { validateTeamSearch } from "@/lib/team-search";
import { t } from "@/i18n";

// Org-level, not nested under a project: the org's whole asset/sensor registry, not anything
// scoped to one team. Assets come from the registry per org (mapAssetsQuery -- DECISIONS.md D15),
// so every tenant with the maps app gets its own map, not IMT's static campus list.

export const Route = createFileRoute("/$org/maps")({
  validateSearch: validateTeamSearch,
  beforeLoad: (ctx) => requireApp(ctx, "maps"),
  // The Google Maps API key comes from apps/api's GET /config at runtime, not a build-time
  // VITE_* var - ensureQueryData means it's already resolved by the time this route renders.
  // Only that (static, tiny) is awaited: the map draws first and the assets + layers arrive after
  // it -- awaiting the asset list here held the whole page blank on a slow registry read, and a
  // failed one replaced the page with the router's error screen. Start the fetch, don't wait.
  loaderDeps: ({ search }) => ({ team: search.team }),
  loader: async ({ context, params, deps }) => {
    void context.queryClient.prefetchQuery(mapAssetsQuery(params.org, deps.team));
    await context.queryClient.ensureQueryData(runtimeConfigQuery(params.org));
  },
  component: MapsPage,
  head: () => ({
    meta: [
      { title: `${t("apps.maps")} | zc8` },
      { name: "description", content: "Real-time sensor map for energy and water monitoring" },
    ],
  }),
});

const NO_ASSETS: MapAsset[] = [];

function MapsPage() {
  const { org } = Route.useParams();
  const { data: config } = useSuspenseQuery(runtimeConfigQuery(org));
  const { team } = Route.useSearch();
  const assetsQuery = useQuery({ ...mapAssetsQuery(org, team), placeholderData: (prev) => prev });
  const assets = assetsQuery.data ?? NO_ASSETS;
  const provisional = assets.filter((a) => a.provisional).length;
  const sensorCount = assets.reduce((sum, a) => sum + a.sensors.length, 0);

  return (
    <div className="flex flex-col h-screen">
      <header className="relative z-20 flex shrink-0  items-center justify-between gap-3 border-b border-sky-100/20 bg-[#0B2036]/95 px-4 py-3 text-white shadow-[0_8px_28px_rgba(2,12,27,0.22)] backdrop-blur-lg">
        <div className="flex items-center gap-3">
          <Link to="/$org" params={{ org }} aria-label={t("nav.home")} title={t("nav.home")} className="text-sky-100/80 transition hover:text-white">
            <Home className="size-5" />
          </Link>
          <span className="text-sky-100/25">|</span>
          <h1 className="text-lg font-bold tracking-tight text-white drop-shadow-sm">
            {t("apps.maps")}{team && <span className="ml-2 text-sm font-normal text-sky-100/70">· {t("maps.teamLabel", { team })}</span>}
          </h1>
        </div>
        <div className="flex items-center gap-4 text-sm text-sky-100/80">
          {!assetsQuery.data ? (
            <span className="text-sky-100/50">{assetsQuery.isError ? t("maps.assetsFailed") : t("maps.loadingAssets")}</span>
          ) : (
            <>
          <span>📍 {t("maps.points", { n: assets.length })}</span>
          {provisional > 0 && (
            <span className="text-sky-100/50">({t("maps.provisional", { n: provisional })})</span>
          )}
          <span className="text-sky-100/50">· {t("maps.sensorsMonitored", { n: sensorCount })}</span>
            </>
          )}
        </div>
      </header>

      <div className="flex-1 relative overflow-hidden">
        {!config.googleMapsApiKey ? (
          <div className="flex items-center justify-center h-full bg-muted">
            <div className="text-center p-8 bg-card rounded-xl shadow max-w-md">
              <p className="text-2xl mb-3">🗺️</p>
              <h2 className="text-xl font-semibold mb-2">{t("maps.keyRequired")}</h2>
              <p className="text-muted-foreground text-sm">
                {t("maps.keyHelp")}
              </p>
            </div>
          </div>
        ) : (
          <MapDashboard apiKey={config.googleMapsApiKey} mapId={config.googleMapId || import.meta.env.VITE_GOOGLE_MAP_ID || "DEMO_MAP_ID"} assets={assets} assetsStatus={assetsQuery.isError && !assetsQuery.data ? "error" : assetsQuery.isPending ? "loading" : "ready"} onRetryAssets={() => void assetsQuery.refetch()} org={org} />
        )}
      </div>
    </div>
  );
}
