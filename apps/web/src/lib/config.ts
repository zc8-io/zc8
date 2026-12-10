import { queryOptions } from "@tanstack/react-query";
import { API_URL } from "@/lib/host";

// Runtime config from apps/api -- never a build-time VITE_* var, so a key changes without a
// rebuild. Since D61 the Google Maps key is the org's own (org admin > Sign-in & keys), else the
// platform's (/admin > Settings): GET /api/orgs/:org/config for a member, GET /api/config for the
// platform default (pages outside an org).

export type RuntimeConfig = {
  googleMapsApiKey: string;
  googleMapId: string;
};

export const runtimeConfigQuery = (org?: string) =>
  queryOptions({
    queryKey: ["runtime-config", org ?? ""],
    queryFn: async (): Promise<RuntimeConfig> => {
      if (org) {
        const res = await fetch(`${API_URL}/api/orgs/${encodeURIComponent(org)}/config`, { credentials: "include" });
        if (res.ok) return res.json() as Promise<RuntimeConfig>;
      }
      const res = await fetch(`${API_URL}/api/config`);
      if (!res.ok) throw new Error(`/api/config responded ${res.status}`);
      return res.json() as Promise<RuntimeConfig>;
    },
    staleTime: 5 * 60_000,
  });
