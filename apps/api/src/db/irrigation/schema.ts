// Irrigation app (DECISIONS.md D51): the org's irrigated areas (a soccer field, an experimental
// plot, a garden), each drawn as a layout in meters with everything that moves or measures water,
// plus the agronomy experiments run on them. One org app (D43); a site usually belongs to a team
// (the Agro team) whose leads and managers edit it.
//
//   sites        -- one irrigated area: its size in meters, a background (soccer pitch, plot, blank),
//                   the registry asset that stands for it (asset_type "field", parent of its
//                   sprinklers and valves), the pipes between elements and the irrigation zones.
//   elements     -- what is placed on the layout, at x/y meters from the top-left corner:
//                     asset-backed   sprinkler, valve, pump, tank, source: registry assets with no
//                                    sensors of their own (created by the app, asset_type = kind)
//                     device-backed  soil (moisture probe, one or several depths), hydrometer
//                                    (pulse_count), pressure (water_pressure), weather (station)
//                   A valve may also name the controller device that reports it (UC511, LNV3-SVC:
//                   solenoid_valve_status, channel = device_index). Devices keep their own registry
//                   asset: placing one on a layout doesn't move it.
//   experiments  -- a study on a site over a period: treatments = groups of zones under the same
//                   regime ("60% vs 80% of field capacity"), compared on moisture per depth, water
//                   applied and weather.
//   experiment_notes -- the field log (irrigated by hand, fertilized, mowed, observation...).
//
// Pipes and zones live as JSON on the site: they only reference elements of the same site and are
// edited with the layout as one document. Elements are rows because they point at assets/devices.
import { sql } from "drizzle-orm";
import { doublePrecision, foreignKey, index, integer, pgSchema, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { organization, team, user } from "../auth/schema";
import { assets, devices } from "../schema";
import { jsonb } from "../jsonb";

export const irrigationSchema = pgSchema("irrigation");

export const SITE_BACKGROUNDS = ["soccer", "plot", "blank"] as const;
export type SiteBackground = (typeof SITE_BACKGROUNDS)[number];
export const ASSET_ELEMENTS = ["sprinkler", "valve", "pump", "tank", "source"] as const;
export const DEVICE_ELEMENTS = ["soil", "hydrometer", "pressure", "weather"] as const;
export const ELEMENT_KINDS = [...ASSET_ELEMENTS, ...DEVICE_ELEMENTS] as const;
export type ElementKind = (typeof ELEMENT_KINDS)[number];
export const EXPERIMENT_STATUSES = ["planned", "running", "done"] as const;
export type ExperimentStatus = (typeof EXPERIMENT_STATUSES)[number];
export const NOTE_KINDS = ["note", "irrigation", "fertilizer", "mowing", "rain", "sowing", "other"] as const;
export type NoteKind = (typeof NOTE_KINDS)[number];

export type Pt = [number, number];
// A pipe from one element to another (water flows from -> to), optionally through bends.
export type Pipe = { id: string; from: string; to: string; bends?: Pt[]; label?: string };
// An irrigation zone (sector): an area of the layout watered together, usually behind one valve;
// target = the moisture band (%) the zone should stay in; meter = the hydrometer that measures its water.
export type Zone = { id: string; name: string; color?: string; polygon: Pt[]; valve?: string | null; meter?: string | null; targetMin?: number | null; targetMax?: number | null };
export type Treatment = { id: string; name: string; zones: string[]; description?: string };

// Per-element settings, by kind:
//   sprinkler   radius (m, its throw), arc (degrees, 360 = full circle), rotation of the arc
//   soil        depths: { [sensorId]: cm } -- which reading is at which depth
//               calibration: { [sensorId]: { a, b } } -- % = a * raw + b, for probes that report a
//               raw value (soil_moisture_raw); never assumed, set from the probe's own calibration
//   hydrometer  litersPerPulse (default 1)
//   valve       channel (device_index on a multi-valve controller)
export type ElementConfig = {
  radius?: number;
  arc?: number;
  depths?: Record<string, number>;
  calibration?: Record<string, { a: number; b: number }>;
  litersPerPulse?: number;
  channel?: number;
};

export const sites = irrigationSchema.table(
  "sites",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    teamId: uuid("team_id").references(() => team.id, { onDelete: "set null" }),
    name: text("name").notNull(),
    description: text("description"),
    background: text("background").$type<SiteBackground>().notNull().default("blank"),
    widthM: doublePrecision("width_m").notNull().default(105),
    lengthM: doublePrecision("length_m").notNull().default(68),
    assetId: uuid("asset_id").references(() => assets.id, { onDelete: "set null" }),
    pipes: jsonb("pipes").$type<Pipe[]>().notNull().default([]),
    zones: jsonb("zones").$type<Zone[]>().notNull().default([]),
    sort: integer("sort").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("irrigation_sites_org_idx").on(table.organizationId),
    foreignKey({ name: "irrigation_sites_team_same_org_fk", columns: [table.organizationId, table.teamId], foreignColumns: [team.organizationId, team.id] }),
    foreignKey({ name: "irrigation_sites_asset_same_org_fk", columns: [table.organizationId, table.assetId], foreignColumns: [assets.organization_id, assets.id] }),
  ],
);

export const elements = irrigationSchema.table(
  "elements",
  {
    id: uuid("id").primaryKey(),
    organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    siteId: uuid("site_id").notNull().references(() => sites.id, { onDelete: "cascade" }),
    kind: text("kind").$type<ElementKind>().notNull(),
    name: text("name").notNull(),
    x: doublePrecision("x").notNull(),
    y: doublePrecision("y").notNull(),
    assetId: uuid("asset_id").references(() => assets.id, { onDelete: "set null" }),
    deviceId: uuid("device_id").references(() => devices.id, { onDelete: "set null" }),
    config: jsonb("config").$type<ElementConfig>().notNull().default({}),
  },
  (table) => [
    index("irrigation_elements_site_idx").on(table.siteId),
    foreignKey({ name: "irrigation_elements_asset_same_org_fk", columns: [table.organizationId, table.assetId], foreignColumns: [assets.organization_id, assets.id] }),
    foreignKey({ name: "irrigation_elements_device_same_org_fk", columns: [table.organizationId, table.deviceId], foreignColumns: [devices.organization_id, devices.id] }),
  ],
);

export const experiments = irrigationSchema.table(
  "experiments",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    siteId: uuid("site_id").notNull().references(() => sites.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    // Objective / hypothesis / method, free text.
    description: text("description"),
    status: text("status").$type<ExperimentStatus>().notNull().default("planned"),
    startsOn: text("starts_on").notNull(), // YYYY-MM-DD (local)
    endsOn: text("ends_on"), // null = open-ended
    treatments: jsonb("treatments").$type<Treatment[]>().notNull().default([]),
    createdBy: uuid("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("irrigation_experiments_site_idx").on(table.siteId)],
);

export const experimentNotes = irrigationSchema.table(
  "experiment_notes",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    experimentId: uuid("experiment_id").notNull().references(() => experiments.id, { onDelete: "cascade" }),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
    kind: text("kind").$type<NoteKind>().notNull().default("note"),
    text: text("text").notNull(),
    // An amount when the kind has one: mm of water or rain, minutes of irrigation, kg/ha...
    amount: doublePrecision("amount"),
    unit: text("unit"),
    // Zones it applies to (empty = the whole site).
    zones: jsonb("zones").$type<string[]>().notNull().default([]),
    createdBy: uuid("created_by").references(() => user.id, { onDelete: "set null" }),
  },
  (table) => [index("irrigation_notes_experiment_idx").on(table.experimentId, table.at)],
);

export type Site = typeof sites.$inferSelect;
export type Element = typeof elements.$inferSelect;
export type Experiment = typeof experiments.$inferSelect;
