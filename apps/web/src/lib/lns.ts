import { queryOptions } from "@tanstack/react-query";
import { API_URL, apiFetch } from "./api";

// LoRaWAN network servers (apps/api/src/routes/lns.ts; DECISIONS.md D30). A ChirpStack tenant
// mirrored into zc8: its applications/device profiles/devices are LoRaWAN groupings in that
// server, unrelated to zc8 apps.
export type LnsProvider = "chirpstackv4" | "thingpark";
export type LnsServer = {
  id: string;
  name: string;
  provider: LnsProvider;
  apiUrl: string;
  // ThingPark (D53): service-account client id and edition
  clientId: string | null;
  edition: "community" | "enterprise" | null;
  tenantId: string | null;
  mqttUrl: string | null;
  mqttUsername: string | null;
  mqttTopic: string;
  mqttDownlinkTopic: string | null;
  forwardUplinks: boolean;
  // ChirpStack (D53): one shared login, or a TLS connection per application with zc8-managed certificates
  mqttAuth: "password" | "certificates";
  hasMqttPassword: boolean;
  // D53: a zl1_ password for NATS's MQTT listener has been issued
  hasNatsMqtt: boolean;
  eventsSeenAt: string | null;
  lastSyncAt: string | null;
  lastError: string | null;
  devices: number;
  registered: number;
};
export type LnsApplication = { id: string; externalId: string; name: string; description: string | null };
export type LnsProfile = { id: string; externalId: string; name: string; region: string | null; macVersion: string | null; regParamsRevision: string | null; supportsOtaa: boolean | null };
export type LnsDevice = {
  id: string;
  devEui: string;
  name: string;
  description: string | null;
  lastSeenAt: string | null;
  application: string;
  applicationId: string;
  deviceProfile: string | null;
  registryDeviceId: string | null;
  model: string | null;
};
export type Param =
  | { name: string; label: string; type: "number"; min: number; max: number; unit?: string; default?: number }
  | { name: string; label: string; type: "enum"; options: { value: number; label: string }[]; default?: number };
export type SettingsField =
  | { name: string; label: string; type: "number"; min: number; max: number; unit?: string }
  | { name: string; label: string; type: "list"; item: Param[]; maxItems: number; key: string };
export type DownlinkStatus = "queued" | "sent" | "delivered" | "failed" | "expired";
export type JobStatus = "running" | "done" | "failed" | "cancelled";
export type ScheduleAction = { kind: "command"; command: string; params?: Record<string, unknown> } | { kind: "rotation" } | { kind: "settings" };
export type CommandSchedule = {
  id: string;
  label: string;
  cron: string;
  action: ScheduleAction;
  enabled: boolean;
  registryDeviceId: string | null;
  deviceGroupId: string | null;
  lastRunAt: string | null;
  nextRunAt: string | null;
};
export type DeviceCommands = {
  model: string;
  canSend: boolean;
  reason: string | null;
  events: boolean;
  link: { devEui: string; lastSeenAt: string | null; batteryLevel: number | null; rssi: number | null; snr: number | null; dr: number | null } | null;
  lastUplink: { at: string; sensorTypes: string[]; dr: number | null; fCnt: number | null } | null;
  commands: { name: string; label: string; transport: "lorawan" | "nats"; params: Param[] }[];
  settingsFields: SettingsField[] | null;
  measurements: { available: string[]; frameConfigured: boolean; maxIds: number | null } | null;
  configs: Partial<Record<"measurements" | "settings", { desired: Record<string, unknown>; desiredVersion: number; appliedVersion: number | null; updatedAt: string }>>;
  jobs: { id: string; kind: "command" | "rotation" | "settings"; label: string; status: JobStatus; step: number; steps: string[]; cycles: number; attempts: number; error: string | null; source: string; createdAt: string; updatedAt: string }[];
  recent: { id: string; command: string; status: DownlinkStatus; error: string | null; createdAt: string; sentAt: string | null; ackedAt: string | null }[];
  schedules: CommandSchedule[];
};

async function json<T>(res: Response): Promise<T> {
  if (!res.ok) {
    const err = new Error(((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? `${res.status}`) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }
  return res.json() as Promise<T>;
}
const base = (org: string) => `${API_URL}/api/orgs/${org}/lns`;

export const lnsServersQuery = (org: string) => queryOptions({ queryKey: ["lns", org], queryFn: async () => json<LnsServer[]>(await apiFetch(base(org))) });
export const lnsCatalogQuery = (org: string, server: string) =>
  queryOptions({ queryKey: ["lns", org, server, "catalog"], queryFn: async () => json<{ applications: LnsApplication[]; deviceProfiles: LnsProfile[] }>(await apiFetch(`${base(org)}/servers/${server}/catalog`)) });
// ChirpStack gateways (D37) with their zc8 registration and the devices they heard in 24 h.
export type LnsGateway = {
  id: string;
  gatewayId: string;
  name: string;
  description: string | null;
  lat: number | null;
  lng: number | null;
  state: "online" | "offline" | "never_seen";
  lastSeenAt: string | null;
  lastUplinkAt: string | null;
  registryDeviceId: string | null;
  model: string | null;
  heard: { devices: number; rssi: number | null; snr: number | null };
};
export type GatewayMetric = { t: number[]; series: { label: string; data: number[] }[] };
export const lnsGatewaysQuery = (org: string, server: string) =>
  queryOptions({ queryKey: ["lns", org, server, "gateways"], queryFn: async () => json<LnsGateway[]>(await apiFetch(`${base(org)}/servers/${server}/gateways`)), refetchInterval: 120_000 });
export const gatewayMetricsQuery = (org: string, gateway: string, range: "24h" | "7d" | "30d") =>
  queryOptions({ queryKey: ["lns", org, "gw-metrics", gateway, range], queryFn: async () => json<{ rx: GatewayMetric; tx: GatewayMetric }>(await apiFetch(`${base(org)}/gateways/${gateway}/metrics?range=${range}`)) });
export const lnsTenantsQuery = (org: string, server: string) =>
  queryOptions({ queryKey: ["lns", org, server, "tenants"], queryFn: async () => json<{ current: string | null; tenants: { id: string; name: string }[] }>(await apiFetch(`${base(org)}/servers/${server}/tenants`)), staleTime: 5 * 60_000 });
export const lnsDevicesQuery = (org: string, server: string) =>
  queryOptions({ queryKey: ["lns", org, server, "devices"], queryFn: async () => json<LnsDevice[]>(await apiFetch(`${base(org)}/servers/${server}/devices`)) });
export const deviceCommandsQuery = (org: string, device: string) =>
  queryOptions({ queryKey: ["device-commands", org, device], queryFn: async () => json<DeviceCommands>(await apiFetch(`${API_URL}/api/orgs/${org}/devices/${device}/commands`)) });

export async function lnsCall<T = unknown>(org: string, method: "POST" | "PATCH" | "DELETE", path: string, body?: unknown) {
  return json<T>(
    await apiFetch(`${base(org)}${path}`, { method, headers: body ? { "Content-Type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined }),
  );
}
async function call<T = unknown>(method: string, url: string, body?: unknown) {
  return json<T>(await apiFetch(url, { method, headers: body !== undefined ? { "Content-Type": "application/json" } : undefined, body: body !== undefined ? JSON.stringify(body) : undefined }));
}
const dev = (org: string, device: string) => `${API_URL}/api/orgs/${org}/devices/${device}`;
export const sendCommand = (org: string, device: string, command: string, params?: Record<string, unknown>) =>
  call<{ transport: string; status?: JobStatus; error?: string | null }>("POST", `${dev(org, device)}/commands`, { command, params });
export const saveDeviceConfig = (org: string, device: string, kind: "measurements" | "settings", desired: Record<string, unknown>) =>
  call<{ desiredVersion: number }>("PUT", `${dev(org, device)}/configs/${kind}`, { desired });
export const startRotation = (org: string, device: string) => call<{ jobId: string; pages: number }>("POST", `${dev(org, device)}/rotation`);
export const applySettings = (org: string, device: string) => call<{ jobId: string | null; downlinks: number; upToDate?: boolean }>("POST", `${dev(org, device)}/settings/apply`);
export const cancelCommandJob = (org: string, job: string) => call("POST", `${API_URL}/api/orgs/${org}/command-jobs/${job}/cancel`);
export const createSchedule = (org: string, body: { label: string; cron: string; action: ScheduleAction; deviceId?: string; deviceGroupId?: string }) =>
  call<CommandSchedule>("POST", `${API_URL}/api/orgs/${org}/command-schedules`, body);
export const updateSchedule = (org: string, id: string, body: Partial<{ label: string; cron: string; action: ScheduleAction; enabled: boolean }>) =>
  call<CommandSchedule>("PATCH", `${API_URL}/api/orgs/${org}/command-schedules/${id}`, body);
export const deleteSchedule = (org: string, id: string) => call("DELETE", `${API_URL}/api/orgs/${org}/command-schedules/${id}`);
export type CertStatus = { mode: "password" | "certificates"; applications: { id: string; name: string; externalId: string; hasCert: boolean; expiresAt: string | null; certError: string | null; seenAt: string | null; connError: string | null }[] };
export const lnsCertsQuery = (org: string, server: string) =>
  queryOptions({ queryKey: ["lns", org, server, "certs"], queryFn: async () => json<CertStatus>(await apiFetch(`${base(org)}/servers/${server}/certificates`)), refetchInterval: 30_000 });
export const saveServerEvents = (org: string, server: string, body: { mqttUrl: string; mqttUsername?: string; mqttPassword?: string; mqttTopic?: string; mqttDownlinkTopic?: string; forwardUplinks?: boolean; mqttAuth?: "password" | "certificates" }) =>
  call<LnsServer>("PUT", `${base(org)}/servers/${server}/events`, body);

// ThingPark provisioning catalog (D53): profiles found by the search, connections, base-station models, RF regions.
export type ThingParkCatalog = {
  profiles: { id: string; name: string }[];
  profilesTotal: number;
  connections: { id: string; name: string }[];
  bsModels: { id: string; name: string }[];
  rfRegions: { id: string; name: string }[];
};
export const thingParkCatalogQuery = (org: string, server: string, q: string) =>
  queryOptions({
    queryKey: ["lns", org, server, "tp-catalog", q],
    queryFn: async () => json<ThingParkCatalog>(await apiFetch(`${base(org)}/servers/${server}/thingpark/catalog?q=${encodeURIComponent(q)}`)),
    staleTime: 5 * 60_000,
  });

// NATS MQTT for a ThingPark connection (D53). The password only in the POST answer, once.
export type NatsMqtt = { url: string; username: string; uplinkTopic: string; downlinkTopic: string; issued?: boolean; issuedAt?: string | null; password?: string };
export const lnsMqttQuery = (org: string, server: string) =>
  queryOptions({ queryKey: ["lns", org, server, "mqtt"], queryFn: async () => json<NatsMqtt>(await apiFetch(`${base(org)}/servers/${server}/mqtt`)) });

// ThingPark (D53): what each API endpoint answers for the account (verification, read-only).
export type ThingParkProbe = { token: boolean; tokenError?: string; endpoints: { name: string; path: string; status: number | null; count: number | null; fields: string[]; error?: string }[] };

// Platform: per-model downlink capabilities (KS3000 measurement frame from Kron's manual).
export type MeasurementFrame = { fPort: number; prefixHex: string; countByte: boolean; suffixHex: string; maxIds: number };
export type ModelCapability = { deviceModel: string; downlinkFPort: number | null; maxPayload: number; measurementFrame: MeasurementFrame | null; updatedAt: string };
export const modelCapabilitiesQuery = () =>
  queryOptions({ queryKey: ["lns", "platform", "models"], queryFn: async () => json<ModelCapability[]>(await apiFetch(`${API_URL}/api/platform/lns/models`)) });
export const saveModelCapability = (model: string, body: { downlinkFPort: number | null; maxPayload: number; measurementFrame: MeasurementFrame | null }) =>
  call<ModelCapability>("PUT", `${API_URL}/api/platform/lns/models/${model}`, body);

// Common schedules, in the org's local time.
export const CRON_PRESETS = [
  { cron: "0 6 * * *", key: "daily6" },
  { cron: "0 18 * * 1-5", key: "weekdays18" },
  { cron: "*/15 * * * *", key: "every15" },
  { cron: "0 * * * *", key: "hourly" },
] as const;

// ChirpStack enum names for new device profiles.
export const LNS_REGIONS = ["AU915", "US915", "EU868", "AS923", "AS923_2", "AS923_3", "AS923_4", "IN865", "KR920", "CN470", "RU864", "EU433"] as const;
export const LNS_MAC_VERSIONS = ["LORAWAN_1_0_0", "LORAWAN_1_0_1", "LORAWAN_1_0_2", "LORAWAN_1_0_3", "LORAWAN_1_0_4", "LORAWAN_1_1_0"] as const;
export const LNS_REG_PARAMS = ["A", "B", "RP002_1_0_0", "RP002_1_0_1", "RP002_1_0_2", "RP002_1_0_3", "RP002_1_0_4", "RP002_1_0_5"] as const;
