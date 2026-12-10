import { queryOptions } from "@tanstack/react-query";
import type { MeContext } from "@zc8/types";
import { API_URL } from "@/lib/host";

// The signed-in user's orgs/teams/apps (apps/api/src/routes/me.ts) -- null when signed out.
// Login and sign-out both do a full page load, so this cache never outlives a session change.

export const meContextQuery = queryOptions({
  queryKey: ["me-context"],
  queryFn: async (): Promise<MeContext | null> => {
    const res = await fetch(`${API_URL}/api/me/context`, { credentials: "include" });
    if (res.status === 401) return null;
    if (!res.ok) throw new Error(`/api/me/context responded ${res.status}`);
    return res.json();
  },
  staleTime: 60_000,
});
