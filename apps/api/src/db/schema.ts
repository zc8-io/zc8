// Registry schema — devices/assets/sensors/bus routing, migrating off the sibling repo's
// sensors.json/devices.json/assets.json files. See README.md's "Registry (Postgres)" section for
// the full design rationale (why device_buses sits above modbus_channels, why the asset override
// lives on sensors rather than modbus_channels, etc.) — this file is just the resulting shape.
//
// Column properties are named snake_case (matching the actual DB column, not the more common
// Drizzle convention of a camelCase TS property mapped to a snake_case column) because Drizzle
// serializes query results using these TS property names verbatim — and this project's own
// documented convention (see README.md's "Naming convention") is that JSON response bodies are
// snake_case throughout, matching InfluxDB's own column names. Table *variable* names
// (deviceBuses, modbusChannels below) stay camelCase since those are just TS import identifiers,
// never serialized.
//
// id columns on devices/assets/sensors reuse the UUIDv7 values already assigned by
// parse-mqtt-to-influxdb3's registries (the same ids already used throughout the timeseries API
// and InfluxDB itself) rather than generating new surrogate keys — there is exactly one identity
// per entity, never a dual id/external-id pair to keep in sync. device_buses/modbus_channels have
// no pre-existing external id, so those get a DB-generated UUID.

//
// Multi-tenancy (apps/docs/src/content/docs/engineering/architecture.md §7): assets/devices/sensors each carry their own
// organization_id (denormalized on sensors so RLS/WHERE never needs a join). Every id is a UUIDv7
// -- DB default uuidv7() now on every table, so rows created here (not imported from the old
// registries) follow the same rule; device_buses/modbus_channels moved off v4 gen_random_uuid().
//
// Added with the zc8 merge (github.com/rogeriocassares/zc8 apps/api/src/db/schema.ts):
//   device_vendors / device_models / device_model_sensors -- the global device catalog.
//     devices.device_model stays the text routing key the Go decoders and the registry API
//     contract use (em300_di, ...), now an FK to device_models.code, so a device can't name a
//     model nobody registered, and the GET /api/registry/v0.1/devices shape is unchanged.
//   device_credentials -- SHA-256 of each device's NATS secret (zd1_{device}_{secret}); its own
//     table so the open registry read routes (select * from devices) can never leak it.
//   device_groups (+ _devices, _sensor_types) -- zc8's "applications", renamed: team-owned
//     groups of devices with per-sensor-type visibility. "Apps" here means UI features.
//   commands -- persistent log of commands.{org}.{device} (JetStream COMMANDS); id = the
//     CommandEnvelope command_id = Nats-Msg-Id.
//   nats_device_profiles (view) -- exactly the fields services/parser and services/nats-auth
//     read from their stub JSON today, ids as 32-hex subject tokens.
//
// Tenant integrity: alongside each plain FK (which carries the on-delete behavior), a composite
// (organization_id, x_id) -> (organization_id, id) FK makes cross-org references impossible at the
// database -- a device can't sit on another org's asset or team, a sensor can't belong to another
// org's device, and so on. MATCH SIMPLE, so a null x_id is simply not checked.
import { sql } from "drizzle-orm";
import {
  pgTable,
  pgView,
  uuid,
  text,
  boolean,
  integer,
  timestamp,
  unique,
  index,
  primaryKey,
  foreignKey,
  type AnyPgColumn,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { jsonb } from "./jsonb";
import { organization, team, user } from "./auth/schema";

const uuidv7Id = () => uuid("id").primaryKey().default(sql`uuidv7()`);

const orgId = () =>
  uuid("organization_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" });

export const VISIBILITIES = ["team", "org", "public"] as const;
// Subject token letter (rt.{org}.{team}.{vis}.{device}, apps/docs/src/content/docs/engineering/nats-design.md) for each value.
export const VISIBILITY_TOKEN = { team: "t", org: "o", public: "p" } as const;
export type Visibility = (typeof VISIBILITIES)[number];
// camera / recorder (D71): a video device -- its connection in security.video_endpoints, its stream(s)
// in security.cameras; a recorder's (DVR/NVR) channels are child devices (parent_device_id + channel).
// virtual (D88): a computed / derived data source with no hardware -- it has no inventory item.
// D93/D94: where things are (the asset tree, see assets below): places (Smart Buildings), points, equipment.
export const ASSET_CATEGORIES = ["place", "point", "equipment"] as const;
export type AssetCategory = (typeof ASSET_CATEGORIES)[number];
export const PLACE_KINDS = ["site", "building", "floor", "room", "zone", "area"] as const;
export type PlaceKind = (typeof PLACE_KINDS)[number];
// D94: the place kinds that can be a SPACE (a place people use: use, capacity, booking, access)
export const SPACE_KINDS = ["room", "zone", "area"] as const satisfies readonly PlaceKind[];
export type SpaceKind = (typeof SPACE_KINDS)[number];
// the place kinds with a position and an outline on the map
export const MAPPED_PLACE_KINDS = ["site", "building", "area"] as const satisfies readonly PlaceKind[];
export type GeoPolygon = { type: "Polygon"; coordinates: [number, number][][] };
export const DEVICE_KINDS = ["end_device", "gateway", "camera", "recorder", "virtual"] as const;
export type DeviceKind = (typeof DEVICE_KINDS)[number];

export type ModelVideo = {
  profile: "dahua"; // Intelbras and Dahua share it: /cam/realmonitor?channel=&subtype=, /cgi-bin/ device API
  streams: { key: "main" | "sub"; subtype: number; note?: string }[];
  live: "main" | "sub"; // the stream browsers watch
  channels: number; // 1 for a camera; a recorder's inputs
  push: boolean; // can it send its video out (RTMP/RTSP)? false = the gateway pulls it
  rtspPort: number;
  httpPort: number;
  events?: string[]; // what its event stream reports (step 5 decodes them)
};

const timestamps = {
  created_at: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updated_at: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
};

// An ASSET (code word only -- the UI never says "asset") is any node of the one tree of where things are (D93/D94):
//   place      -- a fixed part of the world: site > building > floor > room / zone, outdoor areas (Smart Buildings).
//                 A place people use (room, zone, area with a use) is called a SPACE.
//   point      -- a measurement point: what is measured and where ("Water inlet - Bloco A"); history survives swaps.
//   equipment  -- a physical thing you own that does not send data itself (hydrometer, panel, pump, vehicle, engine).
// A DEVICE (public.devices) is the box that sends data; it is installed on any asset (device_installations).
// An ITEM (inventory.items) is one physical box you own: every device and every equipment has exactly one.
// sensors.asset_id lets one device's readings belong to different assets (a UC100 reading three meters on one bus).
export const assets = pgTable(
  "assets",
  {
    id: uuidv7Id(),
    organization_id: orgId(),
    asset_name: text("asset_name").notNull(),
    asset_slug: text("asset_slug").notNull(),
    asset_type: text("asset_type"),
    asset_coords: jsonb("asset_coords"),
    // Map marker icon file (apps/web public/icons/assets/), null = default pin. Was the static
    // @zc8/assets locations.ts `icon` field (DECISIONS.md D15).
    map_icon: text("map_icon"),
    parent_asset_id: uuid("parent_asset_id").references((): AnyPgColumn => assets.id),
    // "place" (registerPlace, Smart Buildings) | "point" (registerPoint) | "equipment" (registerEquipment, gets an
    // Inventory item) | null = not classified yet.
    category: text("category").$type<AssetCategory | null>(),
    // D94: a place's outline (GeoJSON Polygon, [lng, lat] rings): sites, buildings, outdoor areas
    boundary: jsonb("boundary").$type<GeoPolygon | null>(),
    // equipment that moves (a vehicle): its location is the GPS of the device installed on it
    mobile: boolean("mobile").notNull().default(false),
    // every asset above this one, root first (trigger zc8_asset_tree) -- "everything in Block H" in one query
    ancestors: uuid("ancestors").array().notNull().default(sql`'{}'`),
    // Owning team (DECISIONS.md D35): who may edit the asset -- org owners/admins always, plus that
    // team's leads; team members only view. Null = org-owned (owners/admins only).
    team_id: uuid("team_id").references(() => team.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (table) => [
    unique("assets_org_slug_key").on(table.organization_id, table.asset_slug),
    index("assets_team_idx").on(table.team_id),
    foreignKey({
      name: "assets_team_same_org_fk",
      columns: [table.organization_id, table.team_id],
      foreignColumns: [team.organizationId, team.id],
    }),
    unique("assets_org_id_key").on(table.organization_id, table.id),
    index("assets_parent_idx").on(table.parent_asset_id),
    foreignKey({
      name: "assets_parent_same_org_fk",
      columns: [table.organization_id, table.parent_asset_id],
      foreignColumns: [table.organization_id, table.id],
    }),
  ],
);

// asset_id is the device's default/"home" asset — where it's physically mounted. A bus-listening
// device (e.g. a Modbus RS485 controller also relaying readings for other physical assets on the
// same bus) sets this to wherever it actually sits; sensors for anything else it relays set their
// own sensors.asset_id override instead of this ever becoming a many-to-many relationship.
export const devices = pgTable(
  "devices",
  {
  id: uuidv7Id(),
  organization_id: orgId(),
  // Owning team -- the {team} subject token. Null = org-owned (campus infrastructure).
  team_id: uuid("team_id").references(() => team.id, { onDelete: "set null" }),
  visibility: text("visibility").$type<Visibility>().notNull().default("org"),
  device_model: text("device_model")
    .notNull()
    .references(() => deviceModels.code, { onUpdate: "cascade" }),
  device_type: text("device_type").notNull(), // "lorawan" | "ip"
  // What the device is in the network (DECISIONS.md D37): "end_device" -- the LoRaWAN term for
  // the sensors/controllers (and every NATS/Wi-Fi device) -- or "gateway" (a LoRaWAN gateway,
  // identified by gateway_id; its ChirpStack side is lns.gateways).
  kind: text("kind").$type<DeviceKind>().notNull().default("end_device"),
  // D79: the device's data class when it differs from its model's (an EM300 on a test rig = "testbench").
  // null = the model's class. Decides which InfluxDB databases its readings go to (DATA_CLASSES).
  data_class: text("data_class"),
  serial_number: text("serial_number"),
  dev_eui: text("dev_eui"),
  // LoRaWAN gateways: the Gateway ID (EUI-64, 16 lowercase hex). dev_eui stays empty for them.
  gateway_id: text("gateway_id"),
  mac_address: text("mac_address"),
  battery_voltage_max: integer("battery_voltage_max"),
  battery_voltage_min: integer("battery_voltage_min"),
  probe_range_m: integer("probe_range_m"),
  allow: boolean("allow").notNull().default(true),
  asset_id: uuid("asset_id").references(() => assets.id),
  metadata: jsonb("metadata").notNull().default({}),
  // A recorder's channel (D71): the DVR/NVR device it is reached through, and which input. A camera
  // behind a recorder has no address of its own; its stream is the recorder's address + this channel.
  parent_device_id: uuid("parent_device_id"),
  channel: integer("channel"),
  created_by: uuid("created_by").references(() => user.id, { onDelete: "set null" }),
  ...timestamps,
  },
  (table) => [
    unique("devices_org_id_key").on(table.organization_id, table.id),
    index("devices_org_idx").on(table.organization_id),
    index("devices_team_idx").on(table.team_id),
    index("devices_dev_eui_idx").on(table.dev_eui),
    uniqueIndex("devices_org_gateway_id_key").on(table.organization_id, table.gateway_id).where(sql`gateway_id is not null`),
    foreignKey({
      name: "devices_asset_same_org_fk",
      columns: [table.organization_id, table.asset_id],
      foreignColumns: [assets.organization_id, assets.id],
    }),
    foreignKey({
      name: "devices_parent_same_org_fk",
      columns: [table.organization_id, table.parent_device_id],
      foreignColumns: [table.organization_id, table.id],
    }).onDelete("cascade"),
    index("devices_parent_idx").on(table.parent_device_id),
    foreignKey({
      name: "devices_team_same_org_fk",
      columns: [table.organization_id, table.team_id],
      foreignColumns: [team.organizationId, team.id],
    }),
  ],
);

// asset_id here is an override, null by default (meaning "same as this sensor's device"). Only
// set explicitly for the exception case — a specific channel on a bus-listening device actually
// belongs to a different physical asset than the device's own home. Effective asset for any
// sensor is `sensor.asset_id ?? device.asset_id`, computed wherever the registry is read.
//
// device_id cascades on delete — deleting a device is deliberately allowed to take its sensors
// with it (confirmed acceptable: these are config rows, not historical data; InfluxDB3 itself is
// untouched either way). asset_id does NOT cascade — deleting an asset must never silently delete
// real registered hardware, so that FK stays RESTRICT (see the registry.ts DELETE handler's
// friendly error for that case).
//
// allow mirrors devices.allow. The deleted direct MQTT writer skipped !allow sensors at decode time;
// services/parser does not read this column, so today it only marks the sensor in the registry.
export const sensors = pgTable(
  "sensors",
  {
  id: uuidv7Id(),
  organization_id: orgId(),
  sensor_type: text("sensor_type")
    .notNull()
    .references((): AnyPgColumn => sensorTypes.code, { onUpdate: "cascade" }),
  device_id: uuid("device_id")
    .notNull()
    .references(() => devices.id, { onDelete: "cascade" }),
  device_index: integer("device_index"),
  sensor_name: text("sensor_name"),
  allow: boolean("allow").notNull().default(true),
  // Set when zc8 switched it off itself ("never_reported": its device reports, never this type);
  // such a sensor turns back on when its type is read (src/registry/activation.ts). Null = by hand.
  inactive_reason: text("inactive_reason"),
  asset_id: uuid("asset_id").references(() => assets.id),
  ...timestamps,
  },
  (table) => [
    index("sensors_device_idx").on(table.device_id),
    index("sensors_org_idx").on(table.organization_id),
    unique("sensors_org_id_key").on(table.organization_id, table.id),
    foreignKey({
      name: "sensors_device_same_org_fk",
      columns: [table.organization_id, table.device_id],
      foreignColumns: [devices.organization_id, devices.id],
    }),
    foreignKey({
      name: "sensors_asset_same_org_fk",
      columns: [table.organization_id, table.asset_id],
      foreignColumns: [assets.organization_id, assets.id],
    }),
  ],
);

// One device can have more than one bus simultaneously (e.g. a UC300's RS485 and RS232 are
// independently-addressed Modbus networks — slave 1 on one is unrelated to slave 1 on the other),
// so bus identity has to live in its own table rather than a single devices.bus_protocol column.
// bus_type stays plain text (not a DB enum) for the same reason sensor_type/device_model do —
// avoiding a Postgres enum that has to be kept in lockstep with the Go ingestion pipeline's own
// definitions in a separate repo.
export const deviceBuses = pgTable("device_buses", {
  id: uuidv7Id(),
  device_id: uuid("device_id")
    .notNull()
    .references(() => devices.id, { onDelete: "cascade" }),
  bus_type: text("bus_type").notNull(), // "modbus_rs485" | "modbus_rs232" | ...
  label: text("label"),
  ...timestamps,
});

// Routing only (channel/slave -> sensor_id) — never asset attribution, which lives on `sensors`
// so it uniformly covers non-Modbus sensors too rather than only ones with a channel row.
export const modbusChannels = pgTable(
  "modbus_channels",
  {
    id: uuidv7Id(),
    device_bus_id: uuid("device_bus_id")
      .notNull()
      .references(() => deviceBuses.id, { onDelete: "cascade" }),
    sensor_id: uuid("sensor_id")
      .notNull()
      .unique()
      .references(() => sensors.id, { onDelete: "cascade" }),
    modbus_channel: integer("modbus_channel").notNull(),
    modbus_slave_id: integer("modbus_slave_id").notNull(),
    ...timestamps,
  },
  (table) => [unique().on(table.device_bus_id, table.modbus_channel, table.modbus_slave_id)]
);

// D86: where a device has been installed / what an asset was measured by (time ranges). Written only by the
// database trigger on devices.asset_id (drizzle/registry/0022): read it, never insert into it.
export const deviceInstallations = pgTable(
  "device_installations",
  {
    id: uuidv7Id(),
    organization_id: uuid("organization_id").notNull(),
    device_id: uuid("device_id").notNull(),
    asset_id: uuid("asset_id"),
    asset_name: text("asset_name"),
    installed_at: timestamp("installed_at", { withTimezone: true }).notNull().defaultNow(),
    removed_at: timestamp("removed_at", { withTimezone: true }),
    installed_by: uuid("installed_by"),
    removed_by: uuid("removed_by"),
    note: text("note"),
    removal_note: text("removal_note"),
  },
  (t) => [index("device_installations_device_idx").on(t.device_id, t.installed_at), index("device_installations_asset_idx").on(t.asset_id, t.installed_at)],
);

// ─── Device catalog (global, not per-org) ────────────────────────────────────────────────────

// The sensor_type vocabulary -- exactly what decoders emit (packages/go-parse record.ST), with each
// type's unit, kind and value type (record.Units; src/registry/sensor-vocabulary.json, synced on every
// migrate by src/registry/vocabulary.ts). Every sensor_type column references it, so nothing can name a
// type no decoder produces; UIs pick from this list, never free text. A type has ONE unit (D86): the
// decoders convert to it, readings never carry it. description stays platform-editable.
// D93: where equipment has stood -- time ranges kept by a trigger on assets.parent_asset_id (never insert here).
export const assetPlacements = pgTable(
  "asset_placements",
  {
    id: uuidv7Id(),
    organization_id: uuid("organization_id").notNull(),
    asset_id: uuid("asset_id").notNull(),
    place_id: uuid("place_id"),
    place_name: text("place_name"),
    placed_at: timestamp("placed_at", { withTimezone: true }).notNull().defaultNow(),
    removed_at: timestamp("removed_at", { withTimezone: true }),
    placed_by: uuid("placed_by"),
    removed_by: uuid("removed_by"),
    note: text("note"),
    removal_note: text("removal_note"),
  },
  (t) => [index("asset_placements_asset_idx").on(t.asset_id, t.placed_at), index("asset_placements_place_idx").on(t.place_id, t.placed_at)],
);

export const sensorTypes = pgTable("sensor_types", {
  id: uuidv7Id(),
  code: text("code").notNull().unique(),
  unit: text("unit"),
  value_type: text("value_type"), // int | float | bool | string (null = not yet classified)
  kind: text("kind"), // quantity | ratio | count | bool | enum | raw | index | id (record.UnitKind)
  unit_verified: boolean("unit_verified").notNull().default(false),
  unit_note: text("unit_note"),
  // D89: readings describe people (lake retention class "personal"); from the vocabulary
  personal: boolean("personal").notNull().default(false),
  description: text("description"),
  // false = present in the database but no longer in go-parse's vocabulary (kept, never deleted,
  // so historical sensors stay valid; hidden from pickers).
  in_decoders: boolean("in_decoders").notNull().default(true),
  ...timestamps,
});

export const deviceVendors = pgTable("device_vendors", {
  id: uuidv7Id(),
  code: text("code").notNull().unique(), // milesight | khomp | kron | imt -- go-parse/devices/<code>
  name: text("name").notNull(),
  description: text("description"),
  ...timestamps,
});

export const deviceModels = pgTable(
  "device_models",
  {
    id: uuidv7Id(),
    vendor_id: uuid("vendor_id")
      .notNull()
      .references(() => deviceVendors.id, { onDelete: "restrict" }),
    // Lowercase merged model_submodel -- the decoder routing key (CLAUDE.md "Routing key table")
    // and InfluxDB3's device_model tag. What devices.device_model references.
    code: text("code").notNull().unique(),
    name: text("name").notNull(),
    device_type: text("device_type").notNull().default("lorawan"), // lorawan | ip | other
    // Registering a device of this model sets devices.kind (D37), e.g. a Milesight UG65 is a gateway.
    kind: text("kind").$type<DeviceKind>().notNull().default("end_device"),
    // Cameras and recorders (D71): how zc8 reaches the model's video -- protocol family (the code for it
    // is src/cameras/profiles.ts), its streams, which one live views use, how many channels, whether it
    // can push. From the maker's manual and a real unit, never guessed. null = not a video device.
    video: jsonb<ModelVideo>("video"),
    // D79: the kind of data the model's readings are (DATA_CLASSES: iot, ev, vehicle, testbench,
    // manufacturing, weblab); null = iot. Devices inherit it; a device or a sensor type can differ.
    data_class: text("data_class"),
    // D94: what the model IS when the device is the meter itself (KS3000 = energy_meter, a LoRaWAN hydrometer =
    // hydrometer): such a device is installed straight at a measurement point, with no equipment row (one box, one item).
    equipment_type: text("equipment_type"),
    description: text("description"),
    ...timestamps,
  },
  (table) => [index("device_models_vendor_idx").on(table.vendor_id)],
);

// Sensor types a model emits (zc8 device_sensors) -- drives UI pickers and InfluxDB value types.
export const deviceModelSensors = pgTable(
  "device_model_sensors",
  {
    id: uuidv7Id(),
    device_model_id: uuid("device_model_id")
      .notNull()
      .references(() => deviceModels.id, { onDelete: "cascade" }),
    sensor_type: text("sensor_type")
      .notNull()
      .references(() => sensorTypes.code, { onUpdate: "cascade" }),
    // no unit here: a sensor type has one unit, in sensor_types (D86)
    value_type: text("value_type").notNull().default("float"), // int | float | bool | string
    // D79: this sensor type's data class when it differs from the model's (a bench PC's room temperature
    // stays "iot" while its 100 Hz channels are "testbench"); null = the model's.
    data_class: text("data_class"),
    description: text("description"),
    ...timestamps,
  },
  (table) => [unique("device_model_sensors_key").on(table.device_model_id, table.sensor_type)],
);

// ─── Device NATS credentials ────────────────────────────────────────────────────────────────

// apps/docs/src/content/docs/engineering/nats-design.md §6: the API creates the secret, stores only its SHA-256, shows
// zd1_{device}_{secret} once. services/nats-auth verifies device logins against this.
export const deviceCredentials = pgTable("device_credentials", {
  device_id: uuid("device_id")
    .primaryKey()
    .references(() => devices.id, { onDelete: "cascade" }),
  secret_sha256: text("secret_sha256").notNull(),
  active: boolean("active").notNull().default(true),
  created_at: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  rotated_at: timestamp("rotated_at", { withTimezone: true }),
});

// ─── Device groups (zc8 "applications") ─────────────────────────────────────────────────────

export const GROUP_KINDS = ["device", "asset", "sensor"] as const;
export type GroupKind = (typeof GROUP_KINDS)[number];

export const deviceGroups = pgTable(
  "device_groups",
  {
    id: uuidv7Id(),
    organization_id: orgId(),
    team_id: uuid("team_id")
      .notNull()
      .references(() => team.id, { onDelete: "cascade" }),
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    description: text("description"),
    visibility: text("visibility").$type<Visibility>().notNull().default("team"),
    // D58: what the group holds -- devices, assets or sensors (members in the matching table below).
    kind: text("kind").$type<GroupKind>().notNull().default("device"),
    created_by: uuid("created_by").references(() => user.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (table) => [
    unique("device_groups_team_slug_key").on(table.team_id, table.slug),
    unique("device_groups_org_id_key").on(table.organization_id, table.id),
    foreignKey({
      name: "device_groups_team_same_org_fk",
      columns: [table.organization_id, table.team_id],
      foreignColumns: [team.organizationId, team.id],
    }),
  ],
);

// A device may belong to many groups (zc8 dropped uq_app_device on purpose).
export const deviceGroupDevices = pgTable(
  "device_group_devices",
  {
    // Only here so both composite FKs below can pin group and device to the same org.
    organization_id: orgId(),
    device_group_id: uuid("device_group_id")
      .notNull()
      .references(() => deviceGroups.id, { onDelete: "cascade" }),
    device_id: uuid("device_id")
      .notNull()
      .references(() => devices.id, { onDelete: "cascade" }),
    assigned_by: uuid("assigned_by").references(() => user.id, { onDelete: "set null" }),
    assigned_at: timestamp("assigned_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.device_group_id, table.device_id], name: "device_group_devices_pkey" }),
    index("device_group_devices_device_idx").on(table.device_id),
    foreignKey({
      name: "device_group_devices_group_same_org_fk",
      columns: [table.organization_id, table.device_group_id],
      foreignColumns: [deviceGroups.organization_id, deviceGroups.id],
    }),
    foreignKey({
      name: "device_group_devices_device_same_org_fk",
      columns: [table.organization_id, table.device_id],
      foreignColumns: [devices.organization_id, devices.id],
    }),
  ],
);

// D58: members of asset groups and sensor groups (same shape and same-org pinning as device groups).
export const assetGroupAssets = pgTable(
  "asset_group_assets",
  {
    organization_id: orgId(),
    group_id: uuid("group_id")
      .notNull()
      .references(() => deviceGroups.id, { onDelete: "cascade" }),
    asset_id: uuid("asset_id")
      .notNull()
      .references(() => assets.id, { onDelete: "cascade" }),
    assigned_by: uuid("assigned_by").references(() => user.id, { onDelete: "set null" }),
    assigned_at: timestamp("assigned_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.group_id, table.asset_id], name: "asset_group_assets_pkey" }),
    index("asset_group_assets_asset_idx").on(table.asset_id),
    foreignKey({ name: "asset_group_assets_group_same_org_fk", columns: [table.organization_id, table.group_id], foreignColumns: [deviceGroups.organization_id, deviceGroups.id] }),
    foreignKey({ name: "asset_group_assets_asset_same_org_fk", columns: [table.organization_id, table.asset_id], foreignColumns: [assets.organization_id, assets.id] }),
  ],
);

export const sensorGroupSensors = pgTable(
  "sensor_group_sensors",
  {
    organization_id: orgId(),
    group_id: uuid("group_id")
      .notNull()
      .references(() => deviceGroups.id, { onDelete: "cascade" }),
    sensor_id: uuid("sensor_id")
      .notNull()
      .references(() => sensors.id, { onDelete: "cascade" }),
    assigned_by: uuid("assigned_by").references(() => user.id, { onDelete: "set null" }),
    assigned_at: timestamp("assigned_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.group_id, table.sensor_id], name: "sensor_group_sensors_pkey" }),
    index("sensor_group_sensors_sensor_idx").on(table.sensor_id),
    foreignKey({ name: "sensor_group_sensors_group_same_org_fk", columns: [table.organization_id, table.group_id], foreignColumns: [deviceGroups.organization_id, deviceGroups.id] }),
    foreignKey({ name: "sensor_group_sensors_sensor_same_org_fk", columns: [table.organization_id, table.sensor_id], foreignColumns: [sensors.organization_id, sensors.id] }),
  ],
);

// Which sensor types the group exposes, each with its own visibility (zc8
// application_sensor_types): e.g. a team-private group can still publish temperature publicly.
export const deviceGroupSensorTypes = pgTable(
  "device_group_sensor_types",
  {
    device_group_id: uuid("device_group_id")
      .notNull()
      .references(() => deviceGroups.id, { onDelete: "cascade" }),
    sensor_type: text("sensor_type")
      .notNull()
      .references(() => sensorTypes.code, { onUpdate: "cascade" }),
    visibility: text("visibility").$type<Visibility>().notNull().default("team"),
    created_at: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.device_group_id, table.sensor_type], name: "device_group_sensor_types_pkey" })],
);

// ─── Commands ───────────────────────────────────────────────────────────────────────────────

export const COMMAND_STATUSES = ["pending", "dispatched", "acked", "failed", "expired"] as const;
export type CommandStatus = (typeof COMMAND_STATUSES)[number];

export const commands = pgTable(
  "commands",
  {
    // = CommandEnvelope.command_id = Nats-Msg-Id on commands.{org}.{device}.
    id: uuidv7Id(),
    organization_id: orgId(),
    device_id: uuid("device_id")
      .notNull()
      .references(() => devices.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    args: jsonb("args").$type<Record<string, string>>().notNull().default({}),
    status: text("status").$type<CommandStatus>().notNull().default("pending"),
    error: text("error"),
    attempts: integer("attempts").notNull().default(0),
    issued_at: timestamp("issued_at", { withTimezone: true }).notNull().defaultNow(),
    expires_at: timestamp("expires_at", { withTimezone: true }),
    acked_at: timestamp("acked_at", { withTimezone: true }),
    created_by: uuid("created_by").references(() => user.id, { onDelete: "set null" }),
  },
  (table) => [
    index("commands_device_idx").on(table.device_id, table.issued_at),
    foreignKey({
      name: "commands_device_same_org_fk",
      columns: [table.organization_id, table.device_id],
      foreignColumns: [devices.organization_id, devices.id],
    }),
  ],
);

// ─── NATS device profiles (view) ────────────────────────────────────────────────────────────

// One row per device, shaped like infra/nats-auth-dev/{device-profiles,identities}.json so the
// parser/nats-auth stubs swap to Postgres with no reshaping. Ids are 32-hex subject tokens;
// team falls back to "none" for org-owned devices (the same token member JWTs use for "no team").
// device_submodel is "" because device_model already carries the merged model_submodel.
export const natsDeviceProfiles = pgView("nats_device_profiles", {
  device: text("device"),
  org: text("org"),
  team: text("team"),
  visibility: text("visibility"),
  device_model: text("device_model"),
  device_submodel: text("device_submodel"),
  provider: text("provider"),
  active: boolean("active"),
  secret_sha256: text("secret_sha256"),
}).as(sql`
  select
    replace(d.id::text, '-', '') as device,
    replace(d.organization_id::text, '-', '') as org,
    coalesce(replace(d.team_id::text, '-', ''), 'none') as team,
    case d.visibility when 'team' then 't' when 'public' then 'p' else 'o' end as visibility,
    d.device_model,
    '' as device_submodel,
    coalesce(d.metadata->>'provider', d.device_type) as provider,
    (d.allow and coalesce(c.active, false)) as active,
    c.secret_sha256
  from public.devices d
  left join public.device_credentials c on c.device_id = d.id
`);

export type Device = typeof devices.$inferSelect;
export type DeviceModel = typeof deviceModels.$inferSelect;
export type DeviceGroup = typeof deviceGroups.$inferSelect;
export type Command = typeof commands.$inferSelect;
