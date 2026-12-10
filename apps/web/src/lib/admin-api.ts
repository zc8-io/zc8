import type { AppRole, GrantScope } from "@zc8/types";
import type { DataClass } from "@zc8/types";
import { queryOptions } from "@tanstack/react-query";
import type { AppSlug } from "@zc8/types";
import { API_URL, apiFetch } from "./api";
import { t } from "@/i18n";

// Admin console API (apps/api/src/routes/{admin,platform}.ts). Members, invitations, team
// create/delete and team membership go through Better Auth's organization client instead
// (authClient.organization.*) -- see features/admin.

export type OrgAdmin = {
  org: { id: string; slug: string; name: string };
  isPlatformAdmin: boolean;
  plan: {
    code: string;
    maxTeams: number;
    maxMembers: number;
    maxDevices: number;
    maxDeviceGroups: number;
    maxPlayers: number;
    sites?: boolean; // D84: the org manages its own sites (Enterprise)
    includedApps: string[] | null;
  };
  usage: { teams: number; members: number; devices: number; deviceGroups: number; players: number };
  apps: { slug: AppSlug; scope: "org" | "team"; inPlan: boolean; installed: boolean; audience?: "teams" | "org" }[];
  teams: {
    id: string;
    slug: string;
    name: string;
    apps: string[];
    labels: Record<string, string>; // instance names (projects.team_apps.label) by app slug
    grants?: Record<string, { role: AppRole; scope: GrantScope }>; // the team's grant per app (D43)
    members: { userId: string; name: string; email: string; role: string }[];
  }[];
  members: { memberId: string; userId: string; name: string; email: string; role: string; teams: string[] }[];
  invitations: { id: string; email: string; role: string | null; team: string | null; expiresAt: string }[];
};

export type PlatformOrgs = {
  plans: { code: string; name: string }[];
  orgs: {
    id: string;
    slug: string;
    name: string;
    createdAt: string;
    plan: string | null;
    status: string | null;
    members: number;
    teams: number;
    devices: number;
  }[];
};

async function json<T>(res: Response): Promise<T> {
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((body as { error?: string; message?: string }).error ?? (body as { message?: string }).message ?? `${res.status}`);
  return body as T;
}

export const orgAdminQuery = (org: string) =>
  queryOptions({
    queryKey: ["org-admin", org],
    queryFn: async () => json<OrgAdmin>(await apiFetch(`${API_URL}/api/orgs/${org}/admin`)),
  });

export const platformOrgsQuery = queryOptions({
  queryKey: ["platform-orgs"],
  queryFn: async () => json<PlatformOrgs>(await apiFetch(`${API_URL}/api/platform/orgs`)),
});

export async function adminCall(method: "GET" | "PUT" | "DELETE" | "PATCH" | "POST", path: string, body?: unknown) {
  return json<unknown>(
    await apiFetch(`${API_URL}${path}`, {
      method,
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    }),
  );
}

// Better Auth client calls resolve to { data, error } instead of throwing; this makes them throw
// so mutations surface errors the same way.
export async function unwrap<T>(p: Promise<{ data: T | null; error: { message?: string } | null }>): Promise<T | null> {
  const { data, error } = await p;
  if (error) throw new Error(error.message ?? "request failed");
  return data;
}

export type Visibility = "team" | "org" | "public";

export type OrgDevices = {
  devices: {
    id: string;
    device_model: string;
    device_type: string;
    serial_number: string | null;
    dev_eui: string | null;
    mac_address: string | null;
    team_id: string | null;
    visibility: Visibility;
    data_class: DataClass | null; // D79: the device's own; null = its model's
    allow: boolean;
    asset_id: string | null;
    credential: "none" | "active" | "revoked";
    groups: string[];
  }[];
  groups: {
    id: string;
    team_id: string;
    slug: string;
    name: string;
    description: string | null;
    visibility: Visibility;
    devices: string[];
    sensorTypes: { sensor_type: string; visibility: Visibility }[];
  }[];
  models: { code: string; name: string; device_type: string; kind: "end_device" | "gateway"; data_class: DataClass | null; vendor: string }[];
  assets: { id: string; name: string; slug: string }[];
  teams: { id: string; slug: string; name: string }[];
};

export const orgDevicesQuery = (org: string) =>
  queryOptions({
    queryKey: ["org-admin", org, "devices"],
    queryFn: async () => json<OrgDevices>(await apiFetch(`${API_URL}/api/orgs/${org}/admin/devices`)),
  });

export const modelSensorsQuery = (code: string) =>
  queryOptions({
    queryKey: ["catalog", code, "sensors"],
    queryFn: async () =>
      json<{ sensor_type: string; unit: string | null; value_type: string }[]>(await apiFetch(`${API_URL}/api/catalog/models/${code}/sensors`)),
    staleTime: 5 * 60_000,
  });

export type Catalog = {
  vendors: { id: string; code: string; name: string }[];
  sensorTypes: { code: string; unit: string | null; value_type: string | null; description: string | null; in_decoders: boolean }[];
  models: {
    id: string;
    code: string;
    name: string;
    device_type: string;
    vendor: string;
    devices: number;
    data_class: DataClass | null; // D79: null = iot
    sensors: { sensor_type: string; unit: string | null; value_type: string; data_class: DataClass | null }[];
  }[];
};

export const catalogQuery = queryOptions({
  queryKey: ["platform-catalog"],
  queryFn: async () => json<Catalog>(await apiFetch(`${API_URL}/api/platform/catalog`)),
});

export const VISIBILITY_LABEL: Record<Visibility, string> = { team: t("visibility.team"), org: t("visibility.org"), public: t("visibility.public") };

export type ConfigField = { name: string; kind: "text" | "number" | "boolean" | "json" | "secret"; required: boolean; default: unknown };

export type OrgIntegrations = {
  types: { type: string; direction: "input" | "output"; label: string; fields: ConfigField[] }[];
  providers: { id: string; code: string; display_name: string; is_lns: boolean }[];
  services: {
    id: string;
    name: string;
    description: string | null;
    service_type: string;
    direction: "input" | "output";
    team_id: string | null;
    provider_id: string | null;
    is_active: boolean;
    updated_at: string;
    config: Record<string, unknown>;
    profiles: string[];
    organization_id: string;
    // D83: the service's own "what to send" (its internal profile and that profile's sources)
    profile_id: string | null;
    sources: OrgIntegrations["profiles"][number]["sources"];
  }[];
  profiles: {
    id: string;
    organization_id: string;
    name: string;
    description: string | null;
    team_id: string | null;
    is_active: boolean;
    services: { service_id: string; role: string; priority: number; is_active: boolean; topic_template: string | null }[];
    sources: {
      id: string;
      kind: "organization" | "team" | "device_group" | "device";
      source_organization_id: string;
      team_id: string | null;
      device_group_id: string | null;
      device_id: string | null;
      sensor_types: string[];
    }[];
  }[];
  options: {
    teams: { id: string; slug: string; name: string }[];
    groups: { id: string; name: string; team_id: string }[];
    devices: { id: string; model: string; serial: string | null; dev_eui: string | null }[];
    publicDevices: { id: string; model: string; serial: string | null; org: string; org_id: string }[];
    publicGroups: { id: string; name: string; org: string; org_id: string }[];
    sensorTypes: { code: string; unit: string | null }[];
  };
};

export const orgIntegrationsQuery = (org: string) =>
  queryOptions({
    queryKey: ["org-admin", org, "integrations"],
    queryFn: async () => json<OrgIntegrations>(await apiFetch(`${API_URL}/api/orgs/${org}/admin/integrations`)),
  });

export type Monitor = { name?: string; x: number; y: number; width: number; height: number; primary?: boolean };
export type Screen = {
  id: string;
  playerId: string;
  name: string;
  col: number;
  row: number;
  aspectW: number;
  aspectH: number;
  orientation: "landscape" | "portrait";
  rotation: 0 | 90 | 180 | 270;
  monitor: number | null;
  dashboardId: string | null;
  page: string | null; // an app page (D76)
  playlistId: string | null;
};
export type KioskOverview = {
  // A player = a paired PC/Pi running kiozc-agent; its monitors are its screens (DECISIONS.md D49).
  players: {
    id: string;
    name: string;
    playlistId: string | null;
    siteAssetId: string | null;
    lastSeenAt: string | null;
    pairedAt: string | null;
    paired: boolean;
    agentSeenAt: string | null;
    agentInfo: Record<string, unknown> | null;
    agentState: "online" | "offline" | null;
    hasScreenshot: boolean;
    screenshotAt: string | null;
    // D72: while set, every screen of this player shows url until cleared
    takeover: { url: string; startedAt: string; startedBy: string | null; label?: string } | null;
    monitors: Monitor[];
    screens: Screen[];
  }[];
  wall: { size: number; maxScreens: number };
  // an item is a dashboard or an app page (D76)
  playlists: { id: string; name: string; items: { dashboardId: string | null; page: string | null; position: number; durationSec: number }[] }[];
  pages: string[];
  dashboards: { id: string; slug: string; title: string; spec: import("./kiosk").DashboardSpec; visibility: string }[];
  sensors: { id: string; label: string; type: string }[];
  assets: { id: string; name: string }[];
  teams: { id: string; slug: string; name: string }[];
};

export const kioskOverviewQuery = (org: string) =>
  queryOptions({
    queryKey: ["kiosk-admin", org],
    queryFn: async () => json<KioskOverview>(await apiFetch(`${API_URL}/api/orgs/${org}/admin/kiosk`)),
    refetchInterval: 30_000, // keeps "last seen" honest
  });
