import { useQuery } from "@tanstack/react-query";
import { API_URL, apiFetch } from "@/lib/api";
import { timeseriesPath, type AssetTimeseries } from "@zc8/assets/types";

/** Fetches (and refreshes every minute) every series for the selected asset. */
export function useAssetTimeseries(assetId: string | null, refreshMs = 60_000) {
  const query = useQuery({
    queryKey: ["asset-timeseries", assetId],
    queryFn: async (): Promise<AssetTimeseries> => {
      // Always through this app's own /maps/data/:assetId - a dev/prod proxy forwards it to
      // apps/api (see vite.config.ts's server.proxy), which normalizes the IoT API's raw response.
      // Through the API host with credentials, not the same-origin /maps/data proxy: in
      // production the session cookie belongs to the API host and a proxied request has none.
      const res = await apiFetch(`${API_URL}${timeseriesPath(assetId!)}`);
      if (!res.ok) throw new Error(String(res.status));
      const data = (await res.json()) as AssetTimeseries;
      // If the shape isn't what's expected (e.g. a raw upstream response slipped through),
      // surface it as a visible error instead of a blank dashboard.
      if (!Array.isArray(data?.series)) throw new Error("unexpected shape");
      return data;
    },
    enabled: assetId !== null,
    refetchInterval: refreshMs,
    // On a failed refresh, keep showing whatever was already on screen rather than clearing it.
    placeholderData: (previous) => previous,
  });

  return {
    data: query.data ?? null,
    loading: query.isLoading,
    error: query.isError,
  };
}
