import { createFileRoute } from "@tanstack/react-router";
import { WorkspaceTabs } from "@/components/WorkspaceTabs";
import { requireApp } from "@/lib/require-app";
import { validateTeamSearch, type TeamSearch } from "@/lib/team-search";
import { FacilitiesApp, type FacilitiesSearch, type FacilitiesTab } from "@/features/facilities/FacilitiesApp";
import { t } from "@/i18n";

// Facilities (DECISIONS.md D44). ?team= = a facilities team's view, ?tab=work|settings,
// ?request= = an open request (what a notification links to), ?new=1[&lat=&lng=] = the report form
// (the sensor map's "Report a problem here" lands on it with the clicked point).
const TABS: FacilitiesTab[] = ["requests", "work", "settings"];
const num = (v: unknown) => {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : undefined;
};
export const Route = createFileRoute("/$org/facilities")({
  validateSearch: (s: Record<string, unknown>): TeamSearch & FacilitiesSearch => {
    const lat = num(s.lat),
      lng = num(s.lng);
    const point = lat !== undefined && lng !== undefined && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
    return {
      ...validateTeamSearch(s),
      tab: TABS.includes(s.tab as FacilitiesTab) && s.tab !== "requests" ? (s.tab as FacilitiesTab) : undefined,
      request: typeof s.request === "string" && /^[0-9a-f-]{36}$/i.test(s.request) ? s.request : undefined,
      new: s.new === true || s.new === 1 || s.new === "1" || s.new === "true" ? true : undefined,
      lat: point ? lat : undefined,
      lng: point ? lng : undefined,
    };
  },
  beforeLoad: (ctx) => requireApp(ctx, "facilities"),
  component: function FacilitiesRoute() {
    const { org } = Route.useParams();
    const { team, ...search } = Route.useSearch();
    return (
      <>
        <WorkspaceTabs org={org} workspace="buildings" current="facilities" />
        <FacilitiesApp org={org} team={team} search={search} />
      </>
    );
  },
  head: () => ({ meta: [{ title: `${t("apps.facilities")} | zc8` }] }),
});
