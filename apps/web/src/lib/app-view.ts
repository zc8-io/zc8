import { queryOptions } from "@tanstack/react-query";
import type { AppSlug, EffectiveRole, GrantScope } from "@zc8/types";
import { API_URL, apiFetch } from "./api";
import { withTeam } from "./team-search";

// The caller's view of an org app (apps/api/src/routes/app-view.ts; DECISIONS.md D43): their role
// there, the scope the view covers (the org, or with ?team= that team's grant) and which of the
// app's features they may use. The API enforces all of it; the web only shows what fits.
export type AppView = {
  role: EffectiveRole;
  scope: GrantScope;
  team: { id: string; slug: string } | null;
  features: Record<string, boolean>;
  grants: { teamSlug: string; role: EffectiveRole; scope: GrantScope; label: string | null }[];
};

export const appViewQuery = (org: string, app: AppSlug, team?: string) =>
  queryOptions({
    queryKey: ["app-view", org, app, team ?? null],
    queryFn: async () => {
      const res = await apiFetch(withTeam(`${API_URL}/api/orgs/${org}/apps/${app}/view`, team));
      if (!res.ok) throw new Error(((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? `${res.status}`);
      return (await res.json()) as AppView;
    },
    staleTime: 30_000,
  });
