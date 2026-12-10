// Inventory app (DECISIONS.md D39; was "Warehouse" until D81, schema warehouse -> inventory): the org's physical inventory -- every item the teams keep,
// lend, install or send to repair, whether or not a device is attached to it.
//
//   settings   -- per org: how its own inventory numbers look (prefix + zero-padded sequence;
//                 "IMT-000123"). Every org numbers its stuff its own way, so the number is the org's
//                 and the UUIDv7 is the platform's.
//   locations  -- where things are kept: site > building > room > shelf > bin (a tree), org-wide or
//                 one team's.
//   items      -- one physical thing: UUIDv7 (the platform identity, printed in the QR code), the
//                 org's inventory number (`code`, unique per org), the maker's serial, an RFID EPC
//                 (unique per org), status, where it is / who has it, and optionally the registry
//                 device it *is* (a sensor, a gateway) and the registry asset it's installed on.
//   movements  -- the item's history, append-only: every check-out, return, move, repair, loss...
//
// The QR code holds a platform URL with the item's id (https://zc8.example.com/w/{32 hex}) -- never the
// org's number, which an org may renumber and which isn't unique across orgs. Scanning it signs the
// viewer in and opens the item, if they may see it.
import { sql } from "drizzle-orm";
import { date, foreignKey, index, integer, numeric, pgSchema, primaryKey, text, timestamp, unique, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { organization, team, user } from "../auth/schema";
import { assets, devices } from "../schema";

export const inventorySchema = pgSchema("inventory");

export const settings = inventorySchema.table(
  "settings",
  {
    organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    codePrefix: text("code_prefix").notNull().default(""),
    codeDigits: integer("code_digits").notNull().default(6),
    nextSeq: integer("next_seq").notNull().default(1),
    // D81: "auto" = zc8 numbers new items (prefix + sequence); "external" = numbers come from the org's own
    // asset system (a printed barcode label): typed or scanned, never generated.
    numbering: text("numbering").$type<"auto" | "external">().notNull().default("auto"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ name: "warehouse_settings_pkey", columns: [t.organizationId] })],
);

// D93: storage only -- places (sites, buildings, rooms) are Smart Buildings' (public.assets, category "place").
export const LOCATION_KINDS = ["cabinet", "shelf", "bin", "other"] as const;
export type LocationKind = (typeof LOCATION_KINDS)[number];

export const locations = inventorySchema.table(
  "locations",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    // null = the org's (any team may store things there); else that team's own storeroom.
    teamId: uuid("team_id").references(() => team.id, { onDelete: "set null" }),
    parentId: uuid("parent_id"),
    kind: text("kind").$type<LocationKind>().notNull().default("other"),
    name: text("name").notNull(),
    // Short label on the shelf, e.g. "A-03" (unique per org when set).
    code: text("code"),
    // D93: the place (Smart Buildings) a top-level storage spot is in; nested ones inherit their parent's
    placeId: uuid("place_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("warehouse_locations_org_id_key").on(t.organizationId, t.id),
    uniqueIndex("warehouse_locations_code_key").on(t.organizationId, t.code),
    index("warehouse_locations_parent_idx").on(t.parentId),
    foreignKey({ name: "warehouse_locations_parent_same_org_fk", columns: [t.organizationId, t.parentId], foreignColumns: [t.organizationId, t.id] }).onDelete("cascade"),
    foreignKey({ name: "warehouse_locations_team_same_org_fk", columns: [t.organizationId, t.teamId], foreignColumns: [team.organizationId, team.id] }),
  ],
);

// in_stock: on its shelf. in_use: checked out to someone (holder). installed: mounted in the field
// (on a registry asset). maintenance: away for repair/calibration. retired / lost: out of service.
export const ITEM_STATUSES = ["in_stock", "in_use", "installed", "maintenance", "retired", "lost"] as const;
export type ItemStatus = (typeof ITEM_STATUSES)[number];

export const items = inventorySchema.table(
  "items",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    // The owning team (null = the org's own stock).
    teamId: uuid("team_id").references(() => team.id, { onDelete: "set null" }),
    // The org's inventory number ("patrimônio"), unique per org; given or generated from settings. null = to be
    // labeled (D86: a device's item in an org whose numbers come from its own asset system, until scanned).
    code: text("code"),
    name: text("name").notNull(),
    category: text("category"),
    manufacturer: text("manufacturer"),
    model: text("model"),
    serialNumber: text("serial_number"),
    // RFID tag (EPC, upper-case hex), unique per org.
    rfidEpc: text("rfid_epc"),
    status: text("status").$type<ItemStatus>().notNull().default("in_stock"),
    locationId: uuid("location_id"),
    // Who has it (in_use): a platform user, or free text for someone without an account.
    holderUserId: uuid("holder_user_id").references(() => user.id, { onDelete: "set null" }),
    holderName: text("holder_name"),
    dueAt: timestamp("due_at", { withTimezone: true }),
    // The registry device this item is (a sensor, a gateway...), and the asset it's installed on.
    deviceId: uuid("device_id"),
    // D93: the equipment asset this item IS (set by the trigger inventory.zc8_equipment_item)
    equipmentId: uuid("equipment_id"),
    // where it is installed / stands (a place or equipment)
    assetId: uuid("asset_id"),
    acquiredAt: date("acquired_at"),
    value: numeric("value", { precision: 14, scale: 2 }),
    notes: text("notes"),
    createdBy: uuid("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("warehouse_items_code_key").on(t.organizationId, t.code),
    uniqueIndex("warehouse_items_rfid_key").on(t.organizationId, t.rfidEpc),
    uniqueIndex("warehouse_items_device_key").on(t.deviceId),
    index("warehouse_items_serial_idx").on(t.organizationId, t.serialNumber),
    index("warehouse_items_team_idx").on(t.teamId),
    index("warehouse_items_location_idx").on(t.locationId),
    index("warehouse_items_holder_idx").on(t.holderUserId),
    foreignKey({ name: "warehouse_items_team_same_org_fk", columns: [t.organizationId, t.teamId], foreignColumns: [team.organizationId, team.id] }),
    foreignKey({ name: "warehouse_items_location_same_org_fk", columns: [t.organizationId, t.locationId], foreignColumns: [locations.organizationId, locations.id] }),
    // ON DELETE SET NULL (device_id) in SQL (warehouse/0004): a deleted device leaves its item, unlinked
    foreignKey({ name: "warehouse_items_device_same_org_fk", columns: [t.organizationId, t.deviceId], foreignColumns: [devices.organization_id, devices.id] }),
    foreignKey({ name: "warehouse_items_asset_same_org_fk", columns: [t.organizationId, t.assetId], foreignColumns: [assets.organization_id, assets.id] }),
  ],
);

export const MOVEMENT_KINDS = ["created", "check_out", "return", "move", "install", "maintenance", "retire", "lost", "found", "edit", "audit"] as const;
export type MovementKind = (typeof MOVEMENT_KINDS)[number];

export const movements = inventorySchema.table(
  "movements",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    itemId: uuid("item_id").notNull().references(() => items.id, { onDelete: "cascade" }),
    kind: text("kind").$type<MovementKind>().notNull(),
    fromStatus: text("from_status").$type<ItemStatus>(),
    toStatus: text("to_status").$type<ItemStatus>(),
    fromLocationId: uuid("from_location_id").references(() => locations.id, { onDelete: "set null" }),
    toLocationId: uuid("to_location_id").references(() => locations.id, { onDelete: "set null" }),
    holderUserId: uuid("holder_user_id").references(() => user.id, { onDelete: "set null" }),
    holderName: text("holder_name"),
    dueAt: timestamp("due_at", { withTimezone: true }),
    note: text("note"),
    byUserId: uuid("by_user_id").references(() => user.id, { onDelete: "set null" }),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("warehouse_movements_item_idx").on(t.itemId, t.at)],
);

export type Item = typeof items.$inferSelect;
export type Location = typeof locations.$inferSelect;
