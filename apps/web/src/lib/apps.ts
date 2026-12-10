import type { LucideIcon } from "lucide-react";
import { Activity, BellRing, Building, Cctv, Cpu, Database, Droplets, Factory, FileText, Flag, FlaskConical, Gauge, HardHat, HeartPulse, PlugZap, Map, MonitorPlay, Package, Plane, Radio, Sprout, Wrench, Zap } from "lucide-react";
import type { AppSlug } from "@zc8/types";
import { t } from "@/i18n";

// UI half of the app catalog (@zc8/types' APP_CATALOG holds slug + data scope). Which of
// these a user actually sees comes from /api/me/context (lib/me-context.ts), never from here.
//
// `devices` and `query` are separate entitlements but one workspace in the UI: the Devices app
// (/$org/devices) shows the registry tabs and/or the Query tab depending on which the org has.
// Both map to the same entry, so menus show "Devices" once (orgAppsUi dedups by route).
export const ORG_APP_UI = {
  maps: { to: "/$org/maps", icon: Map, label: t("apps.maps") },
  energy: { to: "/$org/energy", icon: Zap, label: t("apps.energy") },
  water: { to: "/$org/water", icon: Droplets, label: t("apps.water") },
  reports: { to: "/$org/reports", icon: FileText, label: t("apps.reports") },
  safety: { to: "/$org/safety", icon: HardHat, label: t("apps.safety") },
  devices: { to: "/$org/devices", icon: Cpu, label: t("apps.devices") },
  query: { to: "/$org/devices", icon: Cpu, label: t("apps.devices") },
  kiosk: { to: "/$org/kiosk", icon: MonitorPlay, label: t("apps.kiosk") },
  alerts: { to: "/$org/alerts", icon: BellRing, label: t("apps.alerts") },
  inventory: { to: "/$org/inventory", icon: Package, label: t("apps.inventory") },
  buildings: { to: "/$org/buildings", icon: Building, label: t("apps.buildings") },
  facilities: { to: "/$org/facilities", icon: Wrench, label: t("apps.facilities") },
  // Org apps since D43 (one of each per org; teams are granted access, not copies).
  testbench: { to: "/$org/testbench", icon: Gauge, label: t("apps.testbench") },
  telemetry: { to: "/$org/telemetry", icon: Radio, label: t("apps.telemetry") },
  live: { to: "/$org/live", icon: Activity, label: t("apps.live") },
  race: { to: "/$org/race", icon: Flag, label: t("apps.race") },
  tvs: { to: "/$org/tvs", icon: Cctv, label: t("apps.tvs") },
  manufacturing: { to: "/$org/manufacturing", icon: Factory, label: t("apps.manufacturing") },
  weblab: { to: "/$org/weblab", icon: FlaskConical, label: t("apps.weblab") },
  irrigation: { to: "/$org/irrigation", icon: Sprout, label: t("apps.irrigation") },
  drones: { to: "/$org/drones", icon: Plane, label: t("apps.drones") },
  sre: { to: "/$org/sre", icon: HeartPulse, label: t("apps.sre") },
  ev: { to: "/$org/ev", icon: PlugZap, label: t("apps.ev") },
  analysis: { to: "/$org/analysis", icon: Database, label: t("apps.analysis") },
} as const satisfies Partial<Record<AppSlug, { to: string; icon: LucideIcon; label: string }>>;

// No team-level apps since D43: every app is the org's, and a team's instance opens it as the team's
// view (/{org}/{app}?team={slug}).

// What an app is for, shown on the org/team home cards.
export const APP_BLURB: Partial<Record<AppSlug, string>> = {
  maps: t("apps.blurb.maps"),
  energy: t("apps.blurb.energy"),
  water: t("apps.blurb.water"),
  race: t("apps.blurb.race"),
  tvs: t("apps.blurb.tvs"),
  manufacturing: t("apps.blurb.manufacturing"),
  weblab: t("apps.blurb.weblab"),
  testbench: t("apps.blurb.testbench"),
  reports: t("apps.blurb.reports"),
  safety: t("apps.blurb.safety"),
  devices: t("apps.blurb.devices"),
  query: t("apps.blurb.devices"),
  kiosk: t("apps.blurb.kiosk"),
  alerts: t("apps.blurb.alerts"),
  inventory: t("apps.blurb.inventory"),
  buildings: t("apps.blurb.buildings"),
  facilities: t("apps.blurb.facilities"),
  telemetry: t("apps.blurb.telemetry"),
  live: t("apps.blurb.live"),
  irrigation: t("apps.blurb.irrigation"),
  drones: t("apps.blurb.drones"),
  sre: t("apps.blurb.sre"),
  ev: t("apps.blurb.ev"),
  analysis: t("apps.blurb.analysis"),
};

export type OrgAppSlug = keyof typeof ORG_APP_UI;

// Workspaces (DECISIONS.md D59): apps that show as ONE entry in the menus and as tabs inside it
// (components/WorkspaceTabs.tsx). Each member keeps its own entitlement, route and deep links; the
// menu entry opens the first member the user may open, under the workspace's name.
export const WORKSPACES = {
  "alerts-reports": {
    label: t("apps.alertsReports"),
    icon: FileText,
    members: [
      { slug: "reports", to: "/$org/reports", label: t("apps.reports") },
      { slug: "alerts", to: "/$org/alerts", label: t("apps.alerts") },
    ],
  },
  buildings: {
    label: t("apps.buildings"),
    icon: Building,
    members: [
      { slug: "buildings", to: "/$org/buildings", label: t("apps.buildings") },
      { slug: "facilities", to: "/$org/facilities", label: t("apps.facilities") },
    ],
  },
  utilities: {
    label: t("apps.energyWater"),
    icon: Zap,
    members: [
      { slug: "energy", to: "/$org/energy", label: t("apps.energy") },
      { slug: "water", to: "/$org/water", label: t("apps.water") },
    ],
  },
  vehicle: {
    label: t("apps.vehicleTelemetry"),
    icon: Radio,
    members: [
      { slug: "telemetry", to: "/$org/telemetry", label: t("apps.telemetry") },
      { slug: "race", to: "/$org/race", label: t("apps.race") },
    ],
  },
} as const satisfies Record<string, { label: string; icon: LucideIcon; members: readonly { slug: AppSlug; to: string; label: string }[] }>;
export type WorkspaceKey = keyof typeof WORKSPACES;
const workspaceOf = (slug: string) => (Object.entries(WORKSPACES) as [WorkspaceKey, (typeof WORKSPACES)[WorkspaceKey]][]).find(([, w]) => w.members.some((m) => m.slug === slug));

// One entry per route: registry + query collapse into the single Devices entry.
function dedupByRoute<T extends { to: string }>(items: T[]): T[] {
  const seen = new Set<string>();
  return items.filter((i) => (seen.has(i.to) ? false : (seen.add(i.to), true)));
}

// A workspace member shows as the workspace (its name and icon), opening that member: the first one
// in the workspace's order the user may open wins the single menu entry.
const asEntry = (slug: OrgAppSlug) => {
  const ws = workspaceOf(slug);
  return ws ? { slug, to: ORG_APP_UI[slug].to, icon: ws[1].icon, label: ws[1].label, group: ws[0] as string } : { slug, ...ORG_APP_UI[slug], group: ORG_APP_UI[slug].to as string };
};
function dedupByGroup<T extends { group: string }>(items: T[]): T[] {
  const seen = new Set<string>();
  return items.filter((i) => (seen.has(i.group) ? false : (seen.add(i.group), true)));
}
const ORDERED = (Object.keys(ORG_APP_UI) as OrgAppSlug[]).sort((a, b) => {
  // Within a workspace, its own member order decides which entry opens.
  const wa = workspaceOf(a), wb = workspaceOf(b);
  if (wa && wb && wa[0] === wb[0]) return wa[1].members.findIndex((m) => m.slug === a) - wb[1].members.findIndex((m) => m.slug === b);
  return 0;
});
export const orgAppsUi = (slugs: readonly string[]) => dedupByGroup(dedupByRoute(ORDERED.filter((s) => slugs.includes(s)).map(asEntry)));
// Every catalog entry, one per workspace (the app launcher lists closed apps too), with the slugs
// it stands for.
export const catalogUi = () => {
  const all = ORDERED.map(asEntry);
  return dedupByGroup(dedupByRoute(all)).map((e) => ({ ...e, slugs: all.filter((x) => x.group === e.group || x.to === e.to).map((x) => x.slug) }));
};

// The label for any app slug (admin screens list templates by slug).
export const appLabel = (slug: string) =>
  slug === "devices" ? t("apps.registry") : slug === "query" ? t("apps.query") : ((ORG_APP_UI as Record<string, { label: string }>)[slug]?.label ?? slug);

// UI for one app instance (a team's use of an app template): its route, icon, default label and
// scope. null for an app this build doesn't know how to render yet.
export function instanceUi(inst: { app: string; scope: "org" | "team" }) {
  return inst.app in ORG_APP_UI ? { scope: "org" as const, ...ORG_APP_UI[inst.app as OrgAppSlug] } : null;
}
