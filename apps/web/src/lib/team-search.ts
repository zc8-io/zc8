// ?team={slug} on org-scoped app routes: which team's *instance* of the app is open
// (apps/docs/src/content/docs/engineering/decisions.md D19). Absent = the org-wide view. Apps that support a team slice read
// it (maps: that team's devices); the rest ignore it. Optional, so every existing link stays valid.
import { createContext, useContext } from "react";

export type TeamSearch = { team?: string };

// The open team instance, for the components of an app that slices by team (Energy/Water Center,
// D35) -- provided by the route, read by whatever builds the app's API queries.
export const TeamSliceContext = createContext<string | undefined>(undefined);
export const useTeamSlice = () => useContext(TeamSliceContext);
// Appends ?team= / &team= to an API URL when a team instance is open.
export const withTeam = (url: string, team?: string) => (team ? `${url}${url.includes("?") ? "&" : "?"}team=${encodeURIComponent(team)}` : url);

export const validateTeamSearch = (search: Record<string, unknown>): TeamSearch => ({
  team: typeof search.team === "string" && search.team ? search.team : undefined,
});
