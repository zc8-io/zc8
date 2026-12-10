// LoRaWAN network servers (DECISIONS.md D30): a mirror of each connected ChirpStack's applications,
// device profiles and devices, kept apart from zc8's own apps/teams/registry. ChirpStack
// "applications" are LoRaWAN groupings in that server -- unrelated to zc8 apps. A ChirpStack device
// may be linked to a zc8 registry device (registry_device_id); unlinked ones are the "not
// registered yet" list the Devices app offers to register.
import { sql } from "drizzle-orm";
import { boolean, index, integer, pgSchema, real, text, timestamp, unique, uuid } from "drizzle-orm/pg-core";
import { jsonb } from "../jsonb";
import { organization, user } from "../auth/schema";
import { deviceGroups, devices } from "../schema";

export const lnsSchema = pgSchema("lns");

export const LNS_PROVIDERS = ["chirpstackv4", "thingpark"] as const;
export type LnsProvider = (typeof LNS_PROVIDERS)[number];

export const lnsServers = lnsSchema.table("servers", {
  id: uuid("id").primaryKey().default(sql`uuidv7()`),
  organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  // chirpstackv4 (D30) | thingpark (Actility ThingPark Community/Enterprise, D53)
  provider: text("provider").$type<LnsProvider>().notNull().default("chirpstackv4"),
  // ChirpStack: gRPC-web base URL of its API, e.g. https://networkserver.example.com.
  // ThingPark: the platform's base URL, e.g. https://community.thingpark.io.
  apiUrl: text("api_url").notNull(),
  // ChirpStack API key / ThingPark service-account client secret, encrypted with SECRETS_KEY
  // (src/lib/secrets.ts); never returned by the API.
  apiKeyEnc: text("api_key_enc").notNull(),
  // ThingPark: the service account's client id (OAuth2 client credentials) and the edition.
  clientId: text("client_id"),
  edition: text("edition").$type<"community" | "enterprise">(),
  // The ChirpStack tenant this connection manages.
  tenantId: text("tenant_id"),
  // ChirpStack's MQTT integration (DECISIONS.md D31): services/input/lns subscribes here for
  // uplinks and ack/txack/status events. Password encrypted like the API key. Null = no events.
  mqttUrl: text("mqtt_url"),
  mqttUsername: text("mqtt_username"),
  mqttPasswordEnc: text("mqtt_password_enc"),
  mqttTopic: text("mqtt_topic").notNull().default("application/+/device/+/event/+"),
  // ThingPark (D53): the topic ThingPark's MQTT connection subscribes to for downlinks (zc8
  // publishes DevEUI_downlink documents there, one per device: .../downlink/{DevEUI}).
  mqttDownlinkTopic: text("mqtt_downlink_topic"),
  // ThingPark over NATS's own MQTT listener (D53): SHA-256 of the secret part of the zl1_ token zc8
  // generated for this connection (the MQTT password ThingPark uses). services/nats-auth checks it
  // and grants only lns/{org}/{server}/up/+ (publish) and .../down/+ (subscribe). Never stored in clear.
  mqttTokenSha256: text("mqtt_token_sha256"),
  mqttTokenCreatedAt: timestamp("mqtt_token_created_at", { withTimezone: true }),
  // Forward registered devices' uplinks into the NATS pipeline (JetStream ingest.{org}.{device}, services/input/lns).
  forwardUplinks: boolean("forward_uplinks").notNull().default(true),
  // How services/input/lns logs in to the server's own broker (ChirpStack, D53):
  //   password      one login (mqtt_username/password) subscribed to every application
  //   certificates  one TLS connection per application with the client certificate ChirpStack issues
  //                 for it (GenerateMqttIntegrationClientCertificate): zc8 generates, stores and renews
  //                 them; ChirpStack's broker lets each read only its application's topics
  mqttAuth: text("mqtt_auth").$type<"password" | "certificates">().notNull().default("password"),
  eventsSeenAt: timestamp("events_seen_at", { withTimezone: true }),
  // A server-level MQTT login's state (services/input/lns, D56): last connect / last error.
  mqttSeenAt: timestamp("mqtt_seen_at", { withTimezone: true }),
  mqttConnError: text("mqtt_conn_error"),
  lastSyncAt: timestamp("last_sync_at", { withTimezone: true }),
  lastError: text("last_error"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const lnsApplications = lnsSchema.table(
  "applications",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    serverId: uuid("server_id").notNull().references(() => lnsServers.id, { onDelete: "cascade" }),
    externalId: text("external_id").notNull(),
    // The ChirpStack tenant it was read from (sync refuses rows of another tenant, D37).
    tenantId: text("tenant_id"),
    name: text("name").notNull(),
    description: text("description"),
    // Its MQTT client certificate (mqtt_auth = "certificates", D53): PEM cert + CA, the key encrypted
    // with SECRETS_KEY; renewed before mqtt_cert_expires_at. mqtt_cert_error = the last generation
    // failure; mqtt_seen_at / mqtt_conn_error = what services/input/lns last saw connecting with it.
    mqttCert: text("mqtt_cert"),
    mqttKeyEnc: text("mqtt_key_enc"),
    mqttCa: text("mqtt_ca"),
    mqttCertExpiresAt: timestamp("mqtt_cert_expires_at", { withTimezone: true }),
    mqttCertError: text("mqtt_cert_error"),
    mqttSeenAt: timestamp("mqtt_seen_at", { withTimezone: true }),
    mqttConnError: text("mqtt_conn_error"),
    syncedAt: timestamp("synced_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique("lns_applications_server_external").on(t.serverId, t.externalId)],
);

export const lnsDeviceProfiles = lnsSchema.table(
  "device_profiles",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    serverId: uuid("server_id").notNull().references(() => lnsServers.id, { onDelete: "cascade" }),
    externalId: text("external_id").notNull(),
    tenantId: text("tenant_id"),
    name: text("name").notNull(),
    region: text("region"),
    macVersion: text("mac_version"),
    regParamsRevision: text("reg_params_revision"),
    supportsOtaa: boolean("supports_otaa"),
    syncedAt: timestamp("synced_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique("lns_device_profiles_server_external").on(t.serverId, t.externalId)],
);

export const lnsDevices = lnsSchema.table(
  "devices",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    serverId: uuid("server_id").notNull().references(() => lnsServers.id, { onDelete: "cascade" }),
    applicationId: uuid("application_id").notNull().references(() => lnsApplications.id, { onDelete: "cascade" }),
    deviceProfileId: uuid("device_profile_id").references(() => lnsDeviceProfiles.id, { onDelete: "set null" }),
    devEui: text("dev_eui").notNull(),
    tenantId: text("tenant_id"),
    name: text("name").notNull(),
    description: text("description"),
    isDisabled: boolean("is_disabled").notNull().default(false),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    // From the last uplink/status events (services/input/lns).
    lastDr: integer("last_dr"),
    lastFCnt: integer("last_f_cnt"),
    lastRssi: integer("last_rssi"),
    lastSnr: real("last_snr"),
    batteryLevel: real("battery_level"),
    margin: integer("margin"),
    registryDeviceId: uuid("registry_device_id").references(() => devices.id, { onDelete: "set null" }),
    syncedAt: timestamp("synced_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique("lns_devices_server_dev_eui").on(t.serverId, t.devEui), index("lns_devices_registry_idx").on(t.registryDeviceId)],
);

// A ChirpStack gateway (D37), mirrored like lns.devices: what the network server knows -- tenant,
// location, state, last seen -- linked to the registry device (devices.kind = "gateway",
// devices.gateway_id) that says where it is installed and who owns it.
export const GATEWAY_STATES = ["online", "offline", "never_seen"] as const;
export type GatewayState = (typeof GATEWAY_STATES)[number];
export const lnsGateways = lnsSchema.table(
  "gateways",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    serverId: uuid("server_id").notNull().references(() => lnsServers.id, { onDelete: "cascade" }),
    tenantId: text("tenant_id"),
    gatewayId: text("gateway_id").notNull(),
    name: text("name").notNull(),
    description: text("description"),
    lat: real("lat"),
    lng: real("lng"),
    altitude: real("altitude"),
    state: text("state").$type<GatewayState>().notNull().default("never_seen"),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    // From the uplinks it relayed (services/input/lns).
    lastUplinkAt: timestamp("last_uplink_at", { withTimezone: true }),
    statsIntervalSec: integer("stats_interval_sec"),
    // Set when it went offline and the org's owners/admins were told (cleared when it is back).
    offlineNotifiedAt: timestamp("offline_notified_at", { withTimezone: true }),
    registryDeviceId: uuid("registry_device_id").references(() => devices.id, { onDelete: "set null" }),
    syncedAt: timestamp("synced_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique("lns_gateways_server_gateway_id").on(t.serverId, t.gatewayId), index("lns_gateways_registry_idx").on(t.registryDeviceId)],
);

export type UplinkRx = { gatewayId: string; rssi: number | null; snr: number | null };

// Platform-wide command catalog per device model (decoder routing key, e.g. lnv3_svc): what a
// dashboard button may send. Payload bytes are fixed here, never built by the browser.
export const commandTemplates = lnsSchema.table(
  "command_templates",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    deviceModel: text("device_model").notNull(),
    name: text("name").notNull(),
    label: text("label").notNull(),
    fPort: integer("f_port").notNull(),
    payloadB64: text("payload_b64").notNull(),
    confirmed: boolean("confirmed").notNull().default(true),
    // "lorawan": payload_b64 on f_port via the network server; "nats": a CommandEnvelope with args
    // to commands.{org}.{device} (services/dispatcher), payload_b64 unused.
    transport: text("transport").$type<"lorawan" | "nats">().notNull().default("lorawan"),
    args: jsonb("args").$type<Record<string, string>>().notNull().default({}),
  },
  (t) => [unique("command_templates_model_name").on(t.deviceModel, t.name)],
);

// Recent uplinks per device (services/input/lns keeps the last 50): what the command engine checks
// a downlink against -- e.g. a KS3000 rotation page counts as applied once an uplink carries
// exactly the measurements that page selected.
export const lnsUplinks = lnsSchema.table(
  "uplinks",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    serverId: uuid("server_id").notNull().references(() => lnsServers.id, { onDelete: "cascade" }),
    lnsDeviceId: uuid("lns_device_id").notNull().references(() => lnsDevices.id, { onDelete: "cascade" }),
    devEui: text("dev_eui").notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull(),
    fCnt: integer("f_cnt"),
    fPort: integer("f_port"),
    dr: integer("dr"),
    sensorTypes: jsonb("sensor_types").$type<string[]>().notNull().default([]),
    payloadB64: text("payload_b64"),
    // Every gateway that heard this uplink (D37): which devices depend on which gateway, coverage.
    rx: jsonb("rx").$type<UplinkRx[]>().notNull().default([]),
  },
  (t) => [index("lns_uplinks_device_idx").on(t.lnsDeviceId, t.receivedAt)],
);

// Per device model (platform-wide): downlink port, the largest payload to pack into one downlink,
// and -- for meters that report a selectable measurement set, like the Kron KS3000 -- the frame
// that selects it. That frame comes from the vendor's manual: prefix bytes, optional count byte,
// one byte per measurement id (ids from the decoder, src/lns/codecs), suffix bytes.
export type MeasurementFrame = { fPort: number; prefixHex: string; countByte: boolean; suffixHex: string; maxIds: number };
export const modelCapabilities = lnsSchema.table("model_capabilities", {
  deviceModel: text("device_model").primaryKey(),
  downlinkFPort: integer("downlink_f_port"),
  maxPayload: integer("max_payload").notNull().default(51),
  measurementFrame: jsonb("measurement_frame").$type<MeasurementFrame | null>(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

// Desired state per device (DECISIONS.md D33). kind "measurements": { pinned, rotating } sensor
// types for a rotation; "settings": the model codec's settings document (e.g. UC100 report
// interval + Modbus channels). applied = the last version the device confirmed.
export const deviceConfigs = lnsSchema.table(
  "device_configs",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    registryDeviceId: uuid("registry_device_id").notNull().references(() => devices.id, { onDelete: "cascade" }),
    kind: text("kind").$type<"measurements" | "settings">().notNull(),
    desired: jsonb("desired").$type<Record<string, unknown>>().notNull(),
    desiredVersion: integer("desired_version").notNull().default(1),
    applied: jsonb("applied").$type<Record<string, unknown> | null>(),
    appliedVersion: integer("applied_version"),
    updatedBy: uuid("updated_by").references(() => user.id, { onDelete: "set null" }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique("device_configs_device_kind").on(t.registryDeviceId, t.kind)],
);

export type JobStep = { label: string; fPort: number; payloadB64: string; confirmed: boolean; expect?: string[] };
export const JOB_STATUSES = ["running", "done", "failed", "cancelled"] as const;
// A sequence of downlinks the engine sends one per uplink (src/lns/engine.ts): a single command,
// a measurement rotation (repeats), or applying a settings version.
export const commandJobs = lnsSchema.table(
  "command_jobs",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    registryDeviceId: uuid("registry_device_id").notNull().references(() => devices.id, { onDelete: "cascade" }),
    kind: text("kind").$type<"command" | "rotation" | "settings">().notNull(),
    label: text("label").notNull(),
    steps: jsonb("steps").$type<JobStep[]>().notNull(),
    step: integer("step").notNull().default(0),
    cycles: integer("cycles").notNull().default(0),
    repeat: boolean("repeat").notNull().default(false),
    status: text("status").$type<(typeof JOB_STATUSES)[number]>().notNull().default("running"),
    attempts: integer("attempts").notNull().default(0),
    error: text("error"),
    configVersion: integer("config_version"),
    source: text("source").$type<"manual" | "schedule" | "alert">().notNull().default("manual"),
    scheduleId: uuid("schedule_id"),
    createdBy: uuid("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("command_jobs_status_idx").on(t.status, t.registryDeviceId)],
);

export type ScheduleAction = { kind: "command"; command: string; params?: Record<string, unknown> } | { kind: "rotation" } | { kind: "settings" };
// Cron-driven actions on one device or every device of a device group (DECISIONS.md D33). Cron is
// 5-field (min hour dom month dow) in the org's local time (REPORTS_UTC_OFFSET_MINUTES).
export const commandSchedules = lnsSchema.table("command_schedules", {
  id: uuid("id").primaryKey().default(sql`uuidv7()`),
  organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
  registryDeviceId: uuid("registry_device_id").references(() => devices.id, { onDelete: "cascade" }),
  deviceGroupId: uuid("device_group_id").references(() => deviceGroups.id, { onDelete: "cascade" }),
  label: text("label").notNull(),
  cron: text("cron").notNull(),
  action: jsonb("action").$type<ScheduleAction>().notNull(),
  enabled: boolean("enabled").notNull().default(true),
  lastRunAt: timestamp("last_run_at", { withTimezone: true }),
  createdBy: uuid("created_by").references(() => user.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const DOWNLINK_STATUSES = ["queued", "sent", "delivered", "failed", "expired"] as const;

// Every downlink requested through zc8 (audit + status).
export const lnsDownlinks = lnsSchema.table(
  "downlinks",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    serverId: uuid("server_id").notNull().references(() => lnsServers.id, { onDelete: "cascade" }),
    lnsDeviceId: uuid("lns_device_id").references(() => lnsDevices.id, { onDelete: "set null" }),
    registryDeviceId: uuid("registry_device_id").references(() => devices.id, { onDelete: "set null" }),
    devEui: text("dev_eui").notNull(),
    command: text("command").notNull(),
    fPort: integer("f_port").notNull(),
    payloadB64: text("payload_b64").notNull(),
    confirmed: boolean("confirmed").notNull(),
    queueItemId: text("queue_item_id"),
    jobId: uuid("job_id").references(() => commandJobs.id, { onDelete: "set null" }),
    jobStep: integer("job_step"),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    ackedAt: timestamp("acked_at", { withTimezone: true }),
    status: text("status").$type<(typeof DOWNLINK_STATUSES)[number]>().notNull().default("queued"),
    error: text("error"),
    requestedBy: uuid("requested_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("lns_downlinks_org_idx").on(t.organizationId, t.createdAt), index("lns_downlinks_queue_idx").on(t.queueItemId)],
);
