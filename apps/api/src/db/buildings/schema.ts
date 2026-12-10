// Smart Buildings (DECISIONS.md D40, D93, D94). The places themselves are nodes of the asset tree (public.assets,
// category "place": site > building > floor > room / zone, outdoor areas), so the same rows show on the map, in
// Devices and in Energy/Water. A SPACE is a place people use (SPACE_KINDS: room, zone, area): it has a use, a
// capacity, booking and access. A device is installed in a place (devices.asset_id), or at a measurement point /
// equipment inside it. This schema only adds what the tree doesn't have:
//
//   place_details  each place's details (a floor's level, area in m2; a space's capacity, use, booking) and, for a
//                  room or zone, its rectangle on the parent floor's plan (normalised 0..1, so it survives a
//                  re-upload at another resolution)
//   plans       one 2D drawing per building or floor: the image browsers show (PNG/JPEG/WebP/SVG;
//               a PDF is rendered to PNG in the browser on upload) plus the original file, as bytea
//   placements  where a device sits on a plan (normalised x, y)
//   computers   the PCs in a room (lab/classroom), each with its installed software; "in use" comes
//               from a small agent on the PC (Bearer zpc1_..., tools/pc-agent) or stays unknown
//   software    what's installed on a computer: typed by a manager, or reported by the agent
//   bookings    the room schedule: members book or request a room (place_details.booking), managers approve
// Who runs the app is the teams' grants on it (projects.team_apps role + scope, D43): manager =
// "admin" (places, plans, devices, computers, bookings), operator = "bookings" (src/buildings/access.ts).
import { sql } from "drizzle-orm";
import { boolean, doublePrecision, foreignKey, index, integer, pgSchema, primaryKey, text, timestamp, unique, uuid } from "drizzle-orm/pg-core";
import { organization, team, user } from "../auth/schema";
import { assets, devices } from "../schema";
import { jsonb } from "../jsonb";
import { bytea } from "../content/schema";

export const buildings = pgSchema("buildings");

// Smart Buildings manages the whole place tree (PLACE_KINDS); SPACE_KINDS are the kinds people use (src/db/schema.ts).
export { PLACE_KINDS, SPACE_KINDS, type PlaceKind, type SpaceKind } from "../schema";
// Who may book a room: off (nobody but managers), open (any app user, confirmed at once),
// approval (app users request, a manager confirms).
export const BOOKING_MODES = ["off", "open", "approval"] as const;
export type BookingMode = (typeof BOOKING_MODES)[number];
export const BOOKING_STATUSES = ["confirmed", "pending", "rejected", "cancelled"] as const;
// what a space is used for: indoor uses, then outdoor ones (D94: a soccer field, a parking lot, a garden, a crop field)
export const SPACE_USES = ["classroom", "lab", "office", "meeting", "auditorium", "library", "hallway", "restroom", "kitchen", "storage", "technical", "sports", "parking", "garden", "crop_field", "event", "other"] as const;
export type Rect = { x: number; y: number; w: number; h: number };

export const placeDetails = buildings.table(
  "place_details",
  {
    assetId: uuid("asset_id").primaryKey(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    level: integer("level"), // floors: 0 = ground, -1 = basement
    areaM2: doublePrecision("area_m2"),
    capacity: integer("capacity"),
    use: text("use"),
    shape: jsonb("shape").$type<Rect | null>(), // rooms/zones: rectangle on the parent floor's plan
    sort: integer("sort").notNull().default(0),
    booking: text("booking").$type<BookingMode>().notNull().default("off"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({ name: "place_details_asset_same_org_fk", columns: [t.organizationId, t.assetId], foreignColumns: [assets.organization_id, assets.id] }).onDelete("cascade"),
    index("place_details_org_idx").on(t.organizationId),
  ],
);

export const plans = buildings.table(
  "plans",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    assetId: uuid("asset_id").notNull(),
    image: bytea("image").notNull(),
    imageMime: text("image_mime").notNull(),
    width: integer("width").notNull(),
    height: integer("height").notNull(),
    sha: text("sha").notNull(), // sha256 hex of image: ETag + cache-busting query
    source: bytea("source"), // the uploaded original when it differs (a PDF)
    sourceMime: text("source_mime"),
    sourceName: text("source_name"),
    bytes: integer("bytes").notNull(),
    updatedBy: uuid("updated_by").references(() => user.id, { onDelete: "set null" }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("plans_asset_key").on(t.assetId),
    foreignKey({ name: "plans_asset_same_org_fk", columns: [t.organizationId, t.assetId], foreignColumns: [assets.organization_id, assets.id] }).onDelete("cascade"),
  ],
);

export const placements = buildings.table(
  "placements",
  {
    deviceId: uuid("device_id").primaryKey(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    planAssetId: uuid("plan_asset_id").notNull(), // the building/floor whose plan it's drawn on
    x: doublePrecision("x").notNull(),
    y: doublePrecision("y").notNull(),
  },
  (t) => [
    foreignKey({ name: "placements_device_same_org_fk", columns: [t.organizationId, t.deviceId], foreignColumns: [devices.organization_id, devices.id] }).onDelete("cascade"),
    foreignKey({ name: "placements_plan_same_org_fk", columns: [t.organizationId, t.planAssetId], foreignColumns: [assets.organization_id, assets.id] }).onDelete("cascade"),
    index("placements_plan_idx").on(t.planAssetId),
  ],
);

export const computers = buildings.table(
  "computers",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    spaceId: uuid("space_id").notNull(), // the room it's in
    name: text("name").notNull(), // what people call it: "PC 07", "Bancada 3"
    hostname: text("hostname"),
    os: text("os"),
    notes: text("notes"),
    tokenHash: text("token_hash"), // sha256 of the agent token's secret (zpc1_{id}_{secret})
    seenAt: timestamp("seen_at", { withTimezone: true }), // last agent report
    inUse: boolean("in_use"), // a user session is active (agent); null = unknown
    inUseSince: timestamp("in_use_since", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("computers_org_id_key").on(t.organizationId, t.id),
    foreignKey({ name: "computers_space_same_org_fk", columns: [t.organizationId, t.spaceId], foreignColumns: [assets.organization_id, assets.id] }).onDelete("cascade"),
    index("computers_space_idx").on(t.spaceId),
  ],
);

export const software = buildings.table(
  "software",
  {
    computerId: uuid("computer_id").notNull(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    version: text("version"),
    publisher: text("publisher"),
    source: text("source").$type<"manual" | "agent">().notNull().default("manual"),
  },
  (t) => [
    primaryKey({ name: "software_pkey", columns: [t.computerId, t.name] }),
    foreignKey({ name: "software_computer_same_org_fk", columns: [t.organizationId, t.computerId], foreignColumns: [computers.organizationId, computers.id] }).onDelete("cascade"),
    index("software_org_idx").on(t.organizationId),
  ],
);

export const bookings = buildings.table(
  "bookings",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    spaceId: uuid("space_id").notNull(),
    title: text("title").notNull(),
    notes: text("notes"),
    startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
    endsAt: timestamp("ends_at", { withTimezone: true }).notNull(),
    status: text("status").$type<(typeof BOOKING_STATUSES)[number]>().notNull(),
    seriesId: uuid("series_id"), // the weekly repeats of one booking share it
    bookedBy: uuid("booked_by").references(() => user.id, { onDelete: "set null" }),
    decidedBy: uuid("decided_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({ name: "bookings_space_same_org_fk", columns: [t.organizationId, t.spaceId], foreignColumns: [assets.organization_id, assets.id] }).onDelete("cascade"),
    index("bookings_space_time_idx").on(t.spaceId, t.startsAt),
    index("bookings_org_time_idx").on(t.organizationId, t.startsAt),
    index("bookings_series_idx").on(t.seriesId),
  ],
);

export type PlaceDetails = typeof placeDetails.$inferSelect;
export type Plan = typeof plans.$inferSelect;
