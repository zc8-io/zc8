// The zc8 app catalog -- the one list of apps that exist, shared by apps/api (access checks,
// /api/me/context) and apps/web (sidebar, route guards). See apps/docs/src/content/docs/engineering/architecture.md §3-4.
//
// `scope` is the *data* axis and decides the URL level: "org" apps read tenant-wide data and live
// at /{org}/{slug}; "team" apps (none left since D43 -- every app belongs to the org, teams hold
// grants on it) would read one team's own data at /{org}/{team}/{slug}.
// *Access* is the other, independent axis and lives in the database, not here:
//   projects.org_apps        -- the org has the app installed (entitlement)
//   projects.team_apps       -- a team uses it, with a role and a scope (D43; org apps included:
//                               maintenance -> energy, whole org, manager)
// UI metadata (icon, label, route) stays in apps/web/src/lib/apps.ts -- this file has no deps.
const CATALOG = {
  maps: { scope: "org" },
  reports: { scope: "org" },
  safety: { scope: "org" },
  // Device registry + provisioning (was "registry"; renamed in drizzle/projects/0004).
  devices: { scope: "org" },
  query: { scope: "org" },
  // Kiosk: kiozc-agent players -- video walls, lobby screens -- with dashboards, playlists, pairing
  // (DECISIONS.md D9-D11; was "displays", renamed D75).
  kiosk: { scope: "org" },
  // Threshold/trend rules on live or stored data -> email + in-platform notifications (D21).
  alerts: { scope: "org" },
  // Energy Center: consumption, demand, power quality and cost from the org's meters (D23).
  energy: { scope: "org" },
  // Water Center: consumption by asset, tank levels, hydrometer management (D24).
  water: { scope: "org" },
  // Flow map: water/energy flows between buildings drawn on the campus map (D25).
  flows: { scope: "org" },
  // Warehouse: the org's physical inventory -- items (with or without a device), their numbers,
  // QR/RFID tags, locations, loans and history; each team keeps its own stock (D39).
  inventory: { scope: "org" },
  // Smart Buildings: buildings > floors > rooms/zones (registry assets), their devices, live comfort,
  // occupancy and energy per space, and 2D floor plans to navigate (D40).
  buildings: { scope: "org" },
  // Facilities: anyone reports a problem (leak, lamp, broken thing) on the map; the facilities team
  // triages it into work orders for its technicians and closes it (D44).
  facilities: { scope: "org" },
  // TVs: every stream the zctv-agents carry -- security cameras, recorders' channels, drones, RTMP/SRT
  // pushers -- as video walls, maps and share links (D27; was "cameras", renamed D75).
  tvs: { scope: "org" },
  telemetry: { scope: "org" },
  // Race analysis: lap/channel analysis of a team vehicle's logged CAN telemetry (D26).
  race: { scope: "org" },
  live: { scope: "org" },
  // Industry Process: a team's production lines as ordered blocks of assets + their devices (D35).
  manufacturing: { scope: "org" },
  // WebLab: remote-controlled real experiments (tank level, motors, chambers), one controller at a
  // time, watched live by the team, the org's students or the public (D36).
  weblab: { scope: "org" },
  // Engine test benches: the org's benches, the engines tested on them and each run's data (D38);
  // an org app since D43 -- teams are granted benches instead of keeping their own copy.
  testbench: { scope: "org" },
  // Irrigation: irrigated areas (a soccer field, an experimental plot) drawn as layouts -- sprinklers,
  // valves, pipes, zones, soil probes by depth, hydrometers, pressure, weather -- and the agronomy
  // experiments run on them (D51).
  irrigation: { scope: "org" },
  // Drones: the org's aircraft (DJI Matrice 4T first) connected through DJI Pilot 2's third-party
  // cloud -- live position and telemetry, flights with tracks and authorizations, routes (D54).
  drones: { scope: "org" },
  // SRE: what is up, down, failing or waiting -- the org's network servers, gateways, video
  // gateways, players, aircraft, commands, silent devices; platform admins also see the services (D56).
  sre: { scope: "org" },
  // xEV Charging: the org's OCPP chargers (services/input/ocpp, a small CSMS) -- members start and stop
  // their own charging and see what it cost; managers add chargers, prices and RFID cards (D60).
  ev: { scope: "org" },
  // Data analysis: SQL over the org's data lake (readings + devices, assets, installations, sensor types with
  // SI units), results as tables, charts, CSV or Parquet; usage counted for pay-as-you-go (D89-D91).
  analysis: { scope: "org" },
} as const satisfies Record<string, { scope: "org" | "team" }>;

export type AppScope = "org" | "team";
// Typed as AppScope (not the literal "org" every entry has now) so code handling team apps stays valid.
export const APP_CATALOG: { readonly [K in keyof typeof CATALOG]: { readonly scope: AppScope } } = CATALOG;
export type AppSlug = keyof typeof APP_CATALOG;

export const APP_SLUGS = Object.keys(APP_CATALOG) as AppSlug[];

export function isAppSlug(slug: string): slug is AppSlug {
  return slug in APP_CATALOG;
}

// ── Team access to an app (DECISIONS.md D43) ────────────────────────────────────────────────
// Apps belong to the org: there is one Energy Center, one Test benches app, ... per org, over the
// org's data. A team's projects.team_apps row is an access grant to it, not a copy of it:
//   role  -- what the team's members may do in the app (features below)
//   scope -- which part of the org's data the team's view (/{org}/{app}?team={slug}) focuses on
// Devices are the org's by default (devices.visibility "org": every app user sees them); one
// restricted to its team ("team") is seen only by that team's members and org owners/admins.
export const APP_ROLES = ["viewer", "operator", "manager"] as const;
export type AppRole = (typeof APP_ROLES)[number];
// "admin" = org owner/admin: everything, everywhere.
export type EffectiveRole = AppRole | "admin";
export const roleRank = (r: EffectiveRole | null | undefined) => (r === "admin" ? 3 : r ? APP_ROLES.indexOf(r) : -1);
export const maxRole = (a: EffectiveRole | null, b: EffectiveRole | null) => (roleRank(a) >= roleRank(b) ? a : b);

//   org     -- everything the org has (what the main app shows)
//   owned   -- devices/items whose owning team is this team
//   assets  -- devices mounted on these assets or anything below them (a building, a sector)
//   groups  -- devices in these device groups
//   items   -- these app items (test benches, ...): apps whose data isn't device-shaped
export type GrantScope =
  | { kind: "org" }
  | { kind: "owned" }
  | { kind: "assets"; ids: string[] }
  | { kind: "groups"; ids: string[] }
  | { kind: "items"; ids: string[] };
export type ScopeKind = GrantScope["kind"];
export const DEFAULT_SCOPE_KINDS: readonly ScopeKind[] = ["org", "owned", "assets", "groups"];
// Apps whose scope means something else than "which devices".
export const APP_SCOPE_KINDS: Partial<Record<AppSlug, readonly ScopeKind[]>> = {
  buildings: ["org", "assets"],
  testbench: ["org", "owned", "items"],
  reports: ["org"],
  alerts: ["org", "owned", "assets", "groups"],
  safety: ["org"],
  kiosk: ["org"],
  facilities: ["org"],
  irrigation: ["org", "owned", "items"],
  drones: ["org", "owned", "items"],
};
export const scopeKindsFor = (app: AppSlug) => APP_SCOPE_KINDS[app] ?? DEFAULT_SCOPE_KINDS;

export function parseGrantScope(v: unknown): GrantScope {
  const o = (v ?? {}) as { kind?: string; ids?: unknown };
  const ids = Array.isArray(o.ids) ? o.ids.filter((x): x is string => typeof x === "string") : [];
  if (o.kind === "owned") return { kind: "owned" };
  if (o.kind === "assets" || o.kind === "groups" || o.kind === "items") return { kind: o.kind, ids };
  return { kind: "org" };
}

// What each role unlocks per app: feature -> the least role that has it (admin has all). Apps not
// listed only distinguish viewing (every role) from managing ("manage", managers).
export const APP_FEATURES: Partial<Record<AppSlug, Record<string, AppRole>>> = {
  energy: { view: "viewer", detail: "viewer", alerts: "operator", reports: "operator", settings: "manager" },
  water: { view: "viewer", detail: "viewer", alerts: "operator", reports: "operator", settings: "manager" },
  testbench: { view: "viewer", runs: "operator", manage: "manager" },
  buildings: { view: "viewer", bookings: "operator", manage: "manager" },
  maps: { view: "viewer", manage: "manager" },
  devices: { view: "viewer", create: "viewer", manage: "manager" },
  alerts: { view: "viewer", create: "operator", manage: "manager" },
  reports: { view: "viewer", create: "operator", manage: "manager" },
  // D44: every app user reports and follows requests; operators are technicians (work orders);
  // managers are the facilities team (triage, dispatch, close, settings).
  facilities: { view: "viewer", request: "viewer", work: "operator", manage: "manager" },
  // D51: operators write the field log; managers edit layouts and experiments.
  irrigation: { view: "viewer", log: "operator", manage: "manager" },
  // D54: operators plan flights and record authorizations; managers add aircraft, pair controllers, edit routes.
  drones: { view: "viewer", fly: "operator", manage: "manager" },
  // D60: every member who may open it charges (their own sessions); managers run the chargers.
  ev: { view: "viewer", charge: "viewer", manage: "manager" },
};
export function canDo(app: AppSlug, role: EffectiveRole | null | undefined, feature: string): boolean {
  if (role === "admin") return true;
  if (!role) return false;
  const need = APP_FEATURES[app]?.[feature] ?? (feature === "manage" ? "manager" : "viewer");
  return roleRank(role) >= roleRank(need);
}

// One app put to one team's purpose (projects.team_apps row): the template (slug + scope), the
// team's own name for it, and the team's grant on it (D43).
export type AppInstance = { app: AppSlug; scope: AppScope; label: string | null; role: AppRole; grant: GrantScope };

// GET /api/me/context -- what the signed-in user can see, already resolved server-side (the web
// only renders it; it never re-derives access rules).
export type MeContext = {
  // platformRole: Better Auth admin-plugin user.role -- "admin" = zc8 platform admin.
  user: { id: string; name: string; email: string; platformRole: string };
  orgs: {
    id: string; // uuid (dashed) -- subjectToken() it for NATS
    slug: string;
    name: string;
    role: string; // auth.member.role: owner | admin | member
    installed: AppSlug[]; // every app the org has installed (plan entitlement), opened or not
    apps: AppSlug[]; // org-scoped apps this user may open in this org
    // The user's role in each of those apps' main (org-wide) view (D43): admin for owners/admins,
    // else the best role among their teams' org-wide grants, viewer when only opened to them.
    roles: Partial<Record<AppSlug, EffectiveRole>>;
    teams: {
      id: string; // uuid (dashed) -- subjectToken() it for NATS rt.{org}.{team}.t.>
      slug: string;
      name: string;
      isMember: boolean; // false = visible only because the user is an org owner/admin
      apps: AppSlug[]; // team-scoped apps this user may open in this team (access checks)
      // Every app instance this team uses -- both scopes -- for navigation. Org-scoped instances
      // open at /{org}/{app}?team={slug}; team-scoped at /{org}/{team}/{app}.
      instances: AppInstance[];
    }[];
  }[];
};

// NATS subject token for a platform id: UUIDv7 as 32 lowercase hex, no dashes (apps/docs/src/content/docs/engineering/nats-design.md
// §2 -- dots/dashes-free, one form everywhere). Postgres stores the dashed uuid; convert only at
// the NATS boundary (subjects, NATS JWT claims, nats-auth identity files).
export const subjectToken = (uuid: string) => uuid.replaceAll("-", "").toLowerCase();

// URL segments a team slug may never take: /{org}/{team} and /{org}/{app} share one level, and the
// static app/console routes win, so a team slugged "maps" would be unreachable. Every org-scoped
// app slug plus the org-level non-app routes (and a few kept free for what's planned).
export const RESERVED_TEAM_SLUGS: ReadonlySet<string> = new Set([
  ...Object.keys(APP_CATALOG),
  "admin",
  "settings",
  "displays",
  "dashboards",
  "apps",
  "teams",
  "api",
  "public",
  "login",
  "logout",
  "new",
]);

// Top-level URL segments an org slug may never take (static routes at /{org}'s level win).
export const RESERVED_ORG_SLUGS: ReadonlySet<string> = new Set([
  "admin",
  "docs",
  "api",
  "d",
  "s",
  "lab",
  "w",
  // a camera's share link (D66)
  "v",
  "public",
  "login",
  "logout",
  "signup",
  "start",
  "accept-invitation",
  "setup",
  "pair",
  "dji",
  "settings",
  "app",
  "www",
  "zc8",
  // the edge serves NATS WebSocket at /nats on every host (D48)
  "nats",
]);
