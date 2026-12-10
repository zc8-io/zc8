import { createFileRoute } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { subjectToken } from "@zc8/types";
import { LiveApp } from "@/features/live/LiveApp";
import { requireApp } from "@/lib/require-app";
import { meContextQuery } from "@/lib/me-context";
import { t } from "@/i18n";

// Live (DECISIONS.md D59): the org's incoming readings by device / asset / sensor, and real-time charts
// pinned from them. ?team=&device=&sensorType= (old links: a team id and a device id) still open with
// that chart pinned.
export const Route = createFileRoute("/$org/live")({
  beforeLoad: (ctx) => requireApp(ctx, "live"),
  validateSearch: (search: Record<string, unknown>): { team?: string; device?: string; sensorType?: string; vis?: "t" | "o" | "p" } => ({
    team: typeof search.team === "string" && search.team ? search.team : undefined,
    device: typeof search.device === "string" && search.device ? search.device : undefined,
    sensorType: typeof search.sensorType === "string" && search.sensorType ? search.sensorType : undefined,
    vis: search.vis === "o" || search.vis === "p" ? search.vis : undefined,
  }),
  component: LivePage,
  head: () => ({ meta: [{ title: `${t("apps.live")} | zc8` }] }),
});

function LivePage() {
  const { org } = Route.useParams();
  const { team, device, sensorType, vis } = Route.useSearch();
  const { data: me } = useQuery(meContextQuery);
  const orgId = me?.orgs.find((o) => o.slug === org)?.id;
  const initial =
    orgId && team && device
      ? { subject: `rt.${subjectToken(orgId)}.${subjectToken(team)}.${vis ?? "t"}.${subjectToken(device)}`, sensorType: sensorType ?? "battery_level", label: sensorType ?? "battery_level" }
      : null;
  if (team && device && !orgId) return null; // wait for the org id to build the old link's chart
  return <LiveApp org={org} initial={initial} />;
}
