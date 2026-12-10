import { queryOptions } from "@tanstack/react-query";
import { toMapAssets } from "@zc8/assets";
import type { Asset, AssetLocation, MapAsset } from "@zc8/assets/types";
import { API_URL, apiFetch } from "@/lib/api";

// The active org's map assets from the registry (apps/api GET /maps/assets -- DECISIONS.md D15),
// replacing the static IMT-only ASSETS list. Positions come from assets.asset_coords; unpositioned
// assets land on the package's provisional staging grid (toMapAssets).
// team: a team's instance of the maps app (?team=) -- only that team's devices' assets.
export const mapAssetsQuery = (org: string, team?: string) =>
  queryOptions({
    queryKey: ["maps", org, "assets", team ?? null],
    queryFn: async (): Promise<MapAsset[]> => {
      const res = await apiFetch(`${API_URL}/api/maps/assets${team ? `?team=${encodeURIComponent(team)}` : ""}`);
      if (!res.ok) throw new Error(`/maps/assets responded ${res.status}`);
      const { assets, locations } = (await res.json()) as { assets: Asset[]; locations: Record<string, AssetLocation> };
      return toMapAssets(assets, locations);
    },
    staleTime: 5 * 60_000,
    // One retry, then the map shows "Couldn't load the sensors / Try again" instead of ~7 s of
    // silent backoff (the map itself is already drawn; MapDashboard).
    retry: 1,
  });
