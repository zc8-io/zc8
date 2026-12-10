// EV charging (DECISIONS.md D60): what OCPP adds on top of a charger's registry device. Written by
// services/input/ocpp (the CSMS: status, sessions, meter progress) and apps/api (chargers, logins,
// tags, prices). Migrations: drizzle/ev.
import { sql } from "drizzle-orm";
import { boolean, doublePrecision, integer, numeric, pgSchema, primaryKey, text, timestamp, unique, uuid } from "drizzle-orm/pg-core";
import { organization, user } from "../auth/schema";
import { devices } from "../schema";

export const evSchema = pgSchema("ev");

export const chargers = evSchema.table(
  "chargers",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    registryDeviceId: uuid("registry_device_id").notNull().references(() => devices.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    // The id the charger sends in its URL (wss://{host}/ocpp/{chargePointId}); unique platform-wide.
    chargePointId: text("charge_point_id").notNull(),
    // Basic-auth password (OCPP Security Profile 1/2), shown once, kept as SHA-256.
    passwordSha256: text("password_sha256"),
    passwordCreatedAt: timestamp("password_created_at", { withTimezone: true }),
    // From the charger's BootNotification.
    vendor: text("vendor"),
    model: text("model"),
    serialNumber: text("serial_number"),
    firmware: text("firmware"),
    connectedAt: timestamp("connected_at", { withTimezone: true }),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    lastBootAt: timestamp("last_boot_at", { withTimezone: true }),
    // Smart charging may limit it (false: e.g. an EVLunic network its own master balances).
    smartCharging: boolean("smart_charging").notNull().default(true),
    // The OCPP version of its current/last connection: "ocpp1.6" | "ocpp2.0.1".
    protocol: text("protocol"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique("ev_chargers_cpid_key").on(t.chargePointId), unique("ev_chargers_device_key").on(t.registryDeviceId)],
);

export const connectors = evSchema.table(
  "connectors",
  {
    organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    chargerId: uuid("charger_id").notNull().references(() => chargers.id, { onDelete: "cascade" }),
    // 0 = the charger as a whole (OCPP StatusNotification connectorId 0).
    connectorId: integer("connector_id").notNull(),
    status: text("status").notNull(),
    errorCode: text("error_code"),
    info: text("info"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.chargerId, t.connectorId], name: "ev_connectors_pkey" })],
);

export const ID_TAG_KINDS = ["app", "rfid"] as const;
export const idTags = evSchema.table("id_tags", {
  id: uuid("id").primaryKey().default(sql`uuidv7()`),
  organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
  // OCPP 1.6 idTag (CiString20). kind "app" = a member's own tag, used when they start charging in zc8.
  idTag: text("id_tag").notNull(),
  userId: uuid("user_id").references(() => user.id, { onDelete: "cascade" }),
  kind: text("kind").$type<(typeof ID_TAG_KINDS)[number]>().notNull().default("rfid"),
  label: text("label"),
  enabled: boolean("enabled").notNull().default(true),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const sessions = evSchema.table("sessions", {
  id: uuid("id").primaryKey().default(sql`uuidv7()`),
  organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
  chargerId: uuid("charger_id").notNull().references(() => chargers.id, { onDelete: "cascade" }),
  connectorId: integer("connector_id").notNull(),
  transactionId: integer("transaction_id").notNull(),
  // OCPP 2.0.1: the charger's own transaction id (a string); null for 1.6 sessions.
  ocppTx: text("ocpp_tx"),
  idTag: text("id_tag").notNull(),
  userId: uuid("user_id").references(() => user.id, { onDelete: "set null" }),
  authorized: boolean("authorized").notNull().default(true),
  status: text("status").$type<"active" | "completed">().notNull().default("active"),
  startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
  stoppedAt: timestamp("stopped_at", { withTimezone: true }),
  meterStartWh: doublePrecision("meter_start_wh").notNull(),
  meterStopWh: doublePrecision("meter_stop_wh"),
  lastMeterWh: doublePrecision("last_meter_wh"),
  lastPowerW: doublePrecision("last_power_w"),
  lastMeterAt: timestamp("last_meter_at", { withTimezone: true }),
  energyWh: doublePrecision("energy_wh").notNull().default(0),
  // Price in force when the session started (charger > group > org), and the resulting cost.
  pricePerKwh: numeric("price_per_kwh", { precision: 12, scale: 4 }),
  currency: text("currency").notNull().default("BRL"),
  cost: numeric("cost", { precision: 14, scale: 4 }),
  stopReason: text("stop_reason"),
  // Smart charging: the limit this session was last given (W) and when.
  limitW: doublePrecision("limit_w"),
  limitSentAt: timestamp("limit_sent_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const TARIFF_SCOPES = ["org", "group", "charger"] as const;
export const tariffs = evSchema.table("tariffs", {
  id: uuid("id").primaryKey().default(sql`uuidv7()`),
  organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
  scope: text("scope").$type<(typeof TARIFF_SCOPES)[number]>().notNull(),
  // org: null; group: a device group (D58); charger: ev.chargers.id.
  targetId: uuid("target_id"),
  pricePerKwh: numeric("price_per_kwh", { precision: 12, scale: 4 }).notNull(),
  currency: text("currency").notNull().default("BRL"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});
