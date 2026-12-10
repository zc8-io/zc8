// Transport layer -- zc8's service registry, typed per-service config tables and integration
// profiles, ported 1:1 (github.com/rogeriocassares/zc8 apps/api/src/db/schema.ts) per
// apps/docs/src/content/docs/engineering/decisions.md D3, with these improvements:
//
//   * UUIDv7 ids; every service/profile belongs to an organization (optionally a team) with
//     composite same-org foreign keys, like the registry.
//   * Config tables are keyed by service_id (PK = FK): exactly one config row per service, no
//     separate surrogate id + unique constraint.
//   * Secret columns (passwords, tokens, auth credentials, TLS private keys) hold AES-256-GCM
//     ciphertext ("v1:<iv>:<ct>", src/lib/secrets.ts) -- D4. The API never returns them.
//   * updated_at on services and configs: the Go WorkerManager restarts an adapter when it moves
//     (zc8 only started/stopped on add/remove, so edits never applied) -- D2.
//   * D1 routing: profiles bind *sources* (a team, device group or single device, optionally
//     filtered to sensor types) instead of zc8's teams.integration_profile_id + device_services.
//     A device can feed any number of profiles; a source may be another org's *public* data.
//
// Service types (zc8's set): input.mqtt, input.grpc-server, input.grpc-pull, input.http-server,
// input.http-pull, input.influxdb3, output.mqtt, output.grpc-push, output.http-push,
// output.influxdb3, output.clickhouse. The TS registry of type -> config table lives in
// src/transport/types.ts.
import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  boolean,
  check,
  date,
  foreignKey,
  index,
  integer,
  pgSchema,
  primaryKey,
  smallint,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { jsonb } from "../jsonb";
import { organization, team, user } from "../auth/schema";
import { deviceGroups, devices, sensorTypes } from "../schema";

export const transport = pgSchema("transport");

const id = () => uuid("id").primaryKey().default(sql`uuidv7()`);
const timestamps = {
  created_at: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updated_at: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
};

export const SERVICE_TYPES = [
  "input.influxdb3",
  "output.mqtt",
  "output.http-push",
  "output.influxdb3",
] as const;
export type ServiceType = (typeof SERVICE_TYPES)[number];

// Payload providers / LoRaWAN network servers (chirpstack, everynet, ttn, ...). Global catalog.
export const serviceProviders = transport.table("service_providers", {
  id: id(),
  code: text("code").notNull().unique(),
  display_name: text("display_name").notNull(),
  description: text("description"),
  is_builtin: boolean("is_builtin").notNull().default(true),
  is_lns: boolean("is_lns").notNull().default(false),
  // Default MQTT subscribe topics for this provider (loaded by input adapters; no hardcoded switch).
  default_subscribe_topics: jsonb<string[]>("default_subscribe_topics").notNull().default([]),
  created_at: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const services = transport.table(
  "services",
  {
    id: id(),
    organization_id: uuid("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    // Optional owning team (scopes who manages it); routing is decided by profiles (D1).
    team_id: uuid("team_id").references(() => team.id, { onDelete: "set null" }),
    name: text("name").notNull(),
    description: text("description"),
    service_type: text("service_type").$type<ServiceType>().notNull(),
    provider_id: uuid("provider_id").references(() => serviceProviders.id, { onDelete: "set null" }),
    // Input from a LoRaWAN network server: a lorawan device may arrive through several such
    // inputs at once (the parser dedups by Nats-Msg-Id).
    is_lorawan: boolean("is_lorawan").notNull().default(false),
    is_active: boolean("is_active").notNull().default(true),
    created_by: uuid("created_by").references(() => user.id, { onDelete: "set null" }),
    updated_by: uuid("updated_by").references(() => user.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (t) => [
    unique("services_org_name_key").on(t.organization_id, t.name),
    unique("services_org_id_key").on(t.organization_id, t.id),
    index("services_type_active_idx").on(t.service_type, t.is_active),
    foreignKey({
      name: "services_team_same_org_fk",
      columns: [t.organization_id, t.team_id],
      foreignColumns: [team.organizationId, team.id],
    }),
  ],
);

// Each service's own NATS identity (apps/docs/src/content/docs/engineering/decisions.md D1): token zs1_{service}_{secret}.
// services/nats-auth verifies secret_sha256 and mints a JWT allowing only that service's
// consumers on the subjects its profile sources route (own org, other orgs' public data). The
// worker process needs the plaintext to connect, so it is also kept AES-GCM-encrypted
// (secret_enc, SECRETS_KEY) -- never returned by the API.
export const serviceCredentials = transport.table("service_credentials", {
  service_id: uuid("service_id")
    .primaryKey()
    .references(() => services.id, { onDelete: "cascade" }),
  secret_sha256: text("secret_sha256").notNull(),
  secret_enc: text("secret_enc").notNull(),
  active: boolean("active").notNull().default(true),
  created_at: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  rotated_at: timestamp("rotated_at", { withTimezone: true }),
});

// ── Per-service config tables (one per service type, PK = service_id) ─────────────────────────

const serviceId = () =>
  uuid("service_id")
    .primaryKey()
    .references(() => services.id, { onDelete: "cascade" });

const tlsClient = {
  use_tls: boolean("use_tls").notNull().default(false),
  tls_ca_cert: text("tls_ca_cert"),
  tls_client_cert: text("tls_client_cert"),
  tls_client_key: text("tls_client_key"), // secret
  tls_skip_verify: boolean("tls_skip_verify").notNull().default(false),
};
const tlsServer = {
  use_tls: boolean("use_tls").notNull().default(false),
  tls_ca_cert: text("tls_ca_cert"),
  tls_cert: text("tls_cert"),
  tls_key: text("tls_key"), // secret
};

const mqttCommon = {
  host: text("host").notNull(),
  port: integer("port").notNull().default(1883),
  username: text("username"),
  password: text("password"), // secret
  qos: smallint("qos").notNull().default(1),
  clean_session: boolean("clean_session").notNull().default(false),
  keep_alive_sec: integer("keep_alive_sec").notNull().default(60),
  connection_timeout_sec: integer("connection_timeout_sec").notNull().default(10),
  max_reconnect_interval_sec: integer("max_reconnect_interval_sec").notNull().default(10),
  ...tlsClient,
};


export const outputMqttConfig = transport.table("service_output_mqtt_config", {
  service_id: serviceId(),
  ...mqttCommon,
  publish_topic_template: text("publish_topic_template").notNull().default("devices/{device_key}/data"),
  ...timestamps,
});


const grpcClient = {
  host: text("host").notNull(),
  port: integer("port").notNull().default(50051),
  service_name: text("service_name").notNull().default(""),
  ...tlsServer,
  connection_timeout_sec: integer("connection_timeout_sec").notNull().default(10),
  keep_alive_sec: integer("keep_alive_sec").notNull().default(60),
  keep_alive_timeout_sec: integer("keep_alive_timeout_sec").notNull().default(20),
  max_idle_conns: integer("max_idle_conns").notNull().default(10),
  max_connections: integer("max_connections").notNull().default(100),
};




const httpClient = {
  base_url: text("base_url").notNull(),
  headers: jsonb<Record<string, string>>("headers").notNull().default({}),
  timeout_sec: integer("timeout_sec").notNull().default(30),
  content_type: text("content_type").notNull().default("application/json"),
  retry_count: integer("retry_count").notNull().default(3),
  retry_delay_sec: integer("retry_delay_sec").notNull().default(5),
  auth_type: text("auth_type").notNull().default("none"),
  auth_credentials: text("auth_credentials"), // secret
  ...tlsServer,
  tls_skip_verify: boolean("tls_skip_verify").notNull().default(false),
};


export const outputHttpPushConfig = transport.table("service_output_httppush_config", {
  service_id: serviceId(),
  ...httpClient,
  method: text("method").notNull().default("POST"),
  ...timestamps,
});

const influx = {
  // D79 step 3: the registered InfluxDB 3 server this service writes to / reads from. When set, the API
  // copies the server's address and (encrypted) token into host/port/use_tls/token and keeps them in sync;
  // the Go adapters keep reading those columns. null = typed by hand, as before.
  instance_id: uuid("instance_id").references((): AnyPgColumn => influxInstances.id, { onDelete: "restrict" }),
  host: text("host").notNull(),
  port: integer("port").notNull().default(8181),
  token: text("token"), // secret
  database: text("database").notNull(), // zc8 "bucket" -- InfluxDB 3 calls it a database
  measurement: text("measurement").notNull().default("sensor_data"),
  use_tls: boolean("use_tls").notNull().default(false),
};

export const outputInfluxdb3Config = transport.table("service_output_influxdb3_config", {
  service_id: serviceId(),
  ...influx,
  write_precision: text("write_precision").notNull().default("ns"),
  batch_size: integer("batch_size").notNull().default(5000),
  flush_interval_ms: integer("flush_interval_ms").notNull().default(2000),
  max_retries: integer("max_retries").notNull().default(3),
  retry_delay_ms: integer("retry_delay_ms").notNull().default(500),
  // Worker goroutines for this adapter, each fetch-batch -> one write -> ack (D2).
  workers: integer("workers").notNull().default(4),
  // Read side follows the write side (D2, D38): with a read token (secret, query-only), apps/api
  // reads the devices this service's profiles route here from this InfluxDB/database -- e.g. the
  // engine test benches' own instance -- instead of the org's default read service / infra.json.
  read_token: text("read_token"),
  ...timestamps,
});

// Read side: where the timeseries API queries an org's data (replaces infra.json influxdb.orgs).
export const inputInfluxdb3Config = transport.table("service_input_influxdb3_config", {
  service_id: serviceId(),
  ...influx,
  ...timestamps,
});


// ── Integration profiles ─────────────────────────────────────────────────────────────────────

export const integrationProfiles = transport.table(
  "integration_profiles",
  {
    id: id(),
    organization_id: uuid("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    team_id: uuid("team_id").references(() => team.id, { onDelete: "set null" }),
    name: text("name").notNull(),
    description: text("description"),
    is_active: boolean("is_active").notNull().default(true),
    // D83: every profile belongs to one service now -- its "what to send"; the UI never shows profiles.
    // The Go workers and nats-auth still read routing through these tables (one profile, one service).
    service_id: uuid("service_id")
      .unique()
      .references(() => services.id, { onDelete: "cascade" }),
    created_by: uuid("created_by").references(() => user.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (t) => [
    unique("integration_profiles_org_name_key").on(t.organization_id, t.name),
    unique("integration_profiles_org_id_key").on(t.organization_id, t.id),
    foreignKey({
      name: "integration_profiles_team_same_org_fk",
      columns: [t.organization_id, t.team_id],
      foreignColumns: [team.organizationId, team.id],
    }),
  ],
);

// Which services a profile routes through. role follows the service type's direction.
export const integrationProfileServices = transport.table(
  "integration_profile_services",
  {
    // FKs named explicitly below: drizzle's generated names exceed Postgres' 63-char limit here.
    organization_id: uuid("organization_id").notNull(),
    profile_id: uuid("profile_id").notNull(),
    service_id: uuid("service_id")
      .notNull()
      .references(() => services.id, { onDelete: "cascade" }),
    role: text("role").$type<"input" | "output">().notNull(),
    priority: integer("priority").notNull().default(0),
    is_active: boolean("is_active").notNull().default(true),
    // Optional topic template override ({org}, {team}, {device}); null = the service's default.
    topic_template: text("topic_template"),
    created_at: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.profile_id, t.service_id], name: "integration_profile_services_pkey" }),
    foreignKey({ name: "ips_org_fk", columns: [t.organization_id], foreignColumns: [organization.id] }).onDelete("cascade"),
    foreignKey({ name: "ips_profile_fk", columns: [t.profile_id], foreignColumns: [integrationProfiles.id] }).onDelete("cascade"),
    index("integration_profile_services_service_idx").on(t.service_id),
    foreignKey({
      name: "integration_profile_services_profile_same_org_fk",
      columns: [t.organization_id, t.profile_id],
      foreignColumns: [integrationProfiles.organization_id, integrationProfiles.id],
    }),
    foreignKey({
      name: "integration_profile_services_service_same_org_fk",
      columns: [t.organization_id, t.service_id],
      foreignColumns: [services.organization_id, services.id],
    }),
  ],
);

// organization = every device of source_organization_id (campus infrastructure is org-owned,
// team-less, so "a team" alone can't express it).
export const SOURCE_KINDS = ["organization", "team", "device_group", "device"] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];

// D1: what data flows into a profile. For kind organization none of team_id/device_group_id/
// device_id is set; otherwise exactly the one matching `kind` (a CHECK constraint -- integrity here outweighs the registry's no-CHECK
// habit). The source may belong to another org (source_organization_id != organization_id) only
// when that data is public; the API checks it on write and NATS permissions enforce it at runtime.
export const integrationProfileSources = transport.table(
  "integration_profile_sources",
  {
    id: id(),
    organization_id: uuid("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    profile_id: uuid("profile_id").notNull(), // FK below (explicit short name)
    kind: text("kind").$type<SourceKind>().notNull(),
    source_organization_id: uuid("source_organization_id").notNull(), // FK below
    team_id: uuid("team_id").references(() => team.id, { onDelete: "cascade" }),
    device_group_id: uuid("device_group_id"), // FK below
    device_id: uuid("device_id").references(() => devices.id, { onDelete: "cascade" }),
    created_by: uuid("created_by").references(() => user.id, { onDelete: "set null" }),
    created_at: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("integration_profile_sources_profile_idx").on(t.profile_id),
    foreignKey({ name: "ipsrc_profile_fk", columns: [t.profile_id], foreignColumns: [integrationProfiles.id] }).onDelete("cascade"),
    foreignKey({ name: "ipsrc_source_org_fk", columns: [t.source_organization_id], foreignColumns: [organization.id] }).onDelete("cascade"),
    foreignKey({ name: "ipsrc_group_fk", columns: [t.device_group_id], foreignColumns: [deviceGroups.id] }).onDelete("cascade"),
    index("integration_profile_sources_device_idx").on(t.device_id),
    foreignKey({
      name: "integration_profile_sources_profile_same_org_fk",
      columns: [t.organization_id, t.profile_id],
      foreignColumns: [integrationProfiles.organization_id, integrationProfiles.id],
    }),
    // The referenced team/group/device must belong to source_organization_id.
    foreignKey({
      name: "integration_profile_sources_team_source_org_fk",
      columns: [t.source_organization_id, t.team_id],
      foreignColumns: [team.organizationId, team.id],
    }),
    foreignKey({
      name: "integration_profile_sources_group_source_org_fk",
      columns: [t.source_organization_id, t.device_group_id],
      foreignColumns: [deviceGroups.organization_id, deviceGroups.id],
    }),
    foreignKey({
      name: "integration_profile_sources_device_source_org_fk",
      columns: [t.source_organization_id, t.device_id],
      foreignColumns: [devices.organization_id, devices.id],
    }),
    check(
      "integration_profile_sources_one_target",
      sql`(${t.kind} = 'organization' and ${t.team_id} is null and ${t.device_group_id} is null and ${t.device_id} is null)
       or (${t.kind} = 'team' and ${t.team_id} is not null and ${t.device_group_id} is null and ${t.device_id} is null)
       or (${t.kind} = 'device_group' and ${t.device_group_id} is not null and ${t.team_id} is null and ${t.device_id} is null)
       or (${t.kind} = 'device' and ${t.device_id} is not null and ${t.team_id} is null and ${t.device_group_id} is null)`,
    ),
  ],
);

// Optional sensor-type filter per source (no rows = every sensor type). A child table rather
// than a text[] so each entry is a real FK into the decoder vocabulary.
export const integrationProfileSourceSensorTypes = transport.table(
  "integration_profile_source_sensor_types",
  {
    source_id: uuid("source_id").notNull(),
    sensor_type: text("sensor_type").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.source_id, t.sensor_type], name: "ipsst_pkey" }),
    foreignKey({ name: "ipsst_source_fk", columns: [t.source_id], foreignColumns: [integrationProfileSources.id] }).onDelete("cascade"),
    foreignKey({ name: "ipsst_sensor_type_fk", columns: [t.sensor_type], foreignColumns: [sensorTypes.code] }).onUpdate("cascade"),
  ],
);

export type Service = typeof services.$inferSelect;
export type IntegrationProfile = typeof integrationProfiles.$inferSelect;
export type IntegrationProfileSource = typeof integrationProfileSources.$inferSelect;

// ── InfluxDB 3 instances (D79, step 1; apps/docs/src/content/docs/engineering/influxdb.md) ──────────
// Servers zc8 connects to with an admin token to list, create and delete databases. organization_id
// null = a platform instance (platform admins manage it; orgs see only the databases assigned to them);
// set = an org's own instance (its owners/admins manage it). Owner-only tables (scripts/apply-rls.ts):
// the tokens open every database of an instance, so the tenant role never reads them; the API reads
// them with ownerDb and filters explicitly.
export const influxInstances = transport.table(
  "influx_instances",
  {
    id: id(),
    organization_id: uuid("organization_id").references(() => organization.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    flavor: text("flavor").notNull().default("core"), // INFLUX_FLAVORS (@zc8/types)
    url: text("url").notNull(), // e.g. http://influxdb3-core:8181
    token: text("token"), // admin token, AES-GCM (D4); never returned
    // false = zc8 only reads (lists databases); creating/deleting is refused -- e.g. a production server
    manage: boolean("manage").notNull().default(true),
    checked_at: timestamp("checked_at", { withTimezone: true }),
    ok: boolean("ok"),
    version: text("version"),
    error: text("error"),
    created_by: uuid("created_by").references(() => user.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (t) => [index("influx_instances_org_idx").on(t.organization_id)],
);

// What zc8 knows about a database beyond what the server says: its data class and role, which org it
// belongs to (on a platform instance: the org it's assigned to), the retention it was created with.
// The live list (names, retention, tables) always comes from the server.
export const influxDatabases = transport.table(
  "influx_databases",
  {
    id: id(),
    instance_id: uuid("instance_id")
      .notNull()
      .references(() => influxInstances.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    data_class: text("data_class"), // DATA_CLASSES (@zc8/types); null = unclassified
    role: text("role"), // main | audit | archive
    organization_id: uuid("organization_id").references(() => organization.id, { onDelete: "set null" }),
    created_by_zc8: boolean("created_by_zc8").notNull().default(false),
    created_by: uuid("created_by").references(() => user.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (t) => [unique("influx_databases_instance_name_key").on(t.instance_id, t.name)],
);

// ── Storage routes (D79 step 4) ───────────────────────────────────────────────────────────────
// The *home* of an org's (or one team's) data of one class: where it is read from (and, once step 6
// lands, written to) from valid_from on. Append-only: a move is a new row with a later valid_from, so a
// read spanning a move reads each period from its own home. service_id = an input.influxdb3 or
// output.influxdb3 service of the org; null = the install's default source (infra.json /
// INFLUXDB_HOST) -- read-only, e.g. the legacy database history lives in. Team rows override the org's
// (team_id null) from their own valid_from.
export const storageRoutes = transport.table(
  "storage_routes",
  {
    id: id(),
    organization_id: uuid("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    team_id: uuid("team_id"),
    data_class: text("data_class").notNull(),
    service_id: uuid("service_id"),
    valid_from: timestamp("valid_from", { withTimezone: true }).notNull().defaultNow(),
    note: text("note"),
    created_by: uuid("created_by").references(() => user.id, { onDelete: "set null" }),
    created_at: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("storage_routes_org_idx").on(t.organization_id, t.data_class),
    foreignKey({ name: "storage_routes_team_same_org_fk", columns: [t.organization_id, t.team_id], foreignColumns: [team.organizationId, team.id] }).onDelete("cascade"),
    foreignKey({ name: "storage_routes_service_same_org_fk", columns: [t.organization_id, t.service_id], foreignColumns: [services.organization_id, services.id] }).onDelete("restrict"),
  ],
);
export type StorageRoute = typeof storageRoutes.$inferSelect;

export type InfluxInstance = typeof influxInstances.$inferSelect;
export type InfluxDatabase = typeof influxDatabases.$inferSelect;

// D91: daily Parquet exports of the org's readings to its own S3-compatible bucket (services/output/lake runs them).
export const lakeExports = transport.table(
  "lake_exports",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    endpoint: text("endpoint"), // null = AWS S3
    region: text("region").notNull().default("us-east-1"),
    bucket: text("bucket").notNull(),
    prefix: text("prefix").notNull().default("zc8"),
    pathStyle: boolean("path_style").notNull().default(false),
    accessKeyId: text("access_key_id").notNull(),
    secretEnc: text("secret_enc").notNull(),
    startDay: date("start_day").notNull(),
    lastDay: date("last_day"),
    lastStatus: text("last_status"),
    lastAt: timestamp("last_at", { withTimezone: true }),
    enabled: boolean("enabled").notNull().default(true),
    createdBy: uuid("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("lake_exports_org_idx").on(t.organizationId)],
);
