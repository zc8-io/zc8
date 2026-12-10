// Drones app (DECISIONS.md D54): the org's aircraft (DJI Matrice 4T first), their flights and the
// routes planned for them. One org app (D43); an aircraft usually belongs to a team.
//
//   aircraft  one aircraft + its remote controller. DJI Pilot 2 on the controller connects to zc8 as
//             a DJI Cloud API "third-party cloud": it opens zc8's pairing page (/dji), which hands it
//             NATS MQTT credentials (zdj1_{aircraft}_{secret}; services/nats-auth grants only this
//             controller's and aircraft's topics). Telemetry (OSD) is decoded like any device's
//             (registry_device_id, model matrice4_t: packages/go-parse/devices/dji) -- live charts, maps,
//             alerts and InfluxDB history work unchanged.
//   flights   one takeoff-to-landing, detected by services/input/lns's DJI bridge from the flight
//             mode: track (downsampled), distance, duration, max height, battery used; plus the
//             pre-flight authorization record (SARPAS/DECEA protocol, FlySafe unlock, checklist).
//   routes    waypoint missions drawn in zc8, exported as DJI WPML (KMZ) for Pilot 2's route library.
import { sql } from "drizzle-orm";
import { boolean, doublePrecision, foreignKey, index, integer, pgSchema, text, timestamp, unique, uuid } from "drizzle-orm/pg-core";
import { organization, team, user } from "../auth/schema";
import { devices } from "../schema";
import { streams } from "../tv/schema";
import { jsonb } from "../jsonb";

export const dronesSchema = pgSchema("drones");

export type DronePosition = { lat: number; lng: number; height?: number; elevation?: number; heading?: number; speed?: number; mode?: number; battery?: number; at: string };
export type TrackPoint = [number, number, number, number | null, number | null]; // [t ms, lat, lng, elevation m, heading °]
export type FlightAuthorization = { sarpas?: string; sarpasValidUntil?: string; flysafe?: string; notes?: string; checklist?: Record<string, boolean> };
// DJI Cloud API live_capacity / live_status (RC properties), as Pilot 2 reports them.
export type LiveCapacity = {
  available_video_number?: number;
  coexist_video_number_max?: number;
  device_list?: { sn: string; camera_list?: { camera_index: string; video_list?: { video_index: string; video_type?: string; switchable_video_types?: string[] }[] }[] }[];
};
export type LiveStatus = { video_id: string; video_type?: string; video_quality?: number; status?: number; error_status?: number };
// method + when sent; result: 0 = done, other = DJI's error code; null = waiting (or no answer: error).
export type LiveCommand = { method: string; videoId: string; at: string; result?: number | null; error?: string | null; answeredAt?: string | null };
export type Waypoint = { lat: number; lng: number; height?: number; speed?: number; actions?: { type: "photo" | "video_start" | "video_stop" | "hover" | "gimbal"; seconds?: number; pitch?: number }[] };

export const aircraft = dronesSchema.table(
  "aircraft",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    teamId: uuid("team_id").references(() => team.id, { onDelete: "set null" }),
    name: text("name").notNull(),
    model: text("model").notNull().default("matrice4_t"),
    // DJI serial numbers: the aircraft and its remote controller (Pilot 2 > About). The controller
    // is the Cloud API "gateway"; nats-auth scopes the login to exactly these two.
    aircraftSn: text("aircraft_sn"),
    rcSn: text("rc_sn"),
    // Which remote controller flies it (rc_plus_2 | rc_plus | rc_pro, @zc8/types DJI_CONTROLLERS):
    // all run DJI Pilot 2 and reach zc8 over IP, so the aircraft's connectivity doesn't depend on it.
    controller: text("controller").notNull().default("rc_plus_2"),
    // The registry device that carries its telemetry (model matrice4_t), created with it.
    registryDeviceId: uuid("registry_device_id").references(() => devices.id, { onDelete: "set null" }),
    mqttTokenSha256: text("mqtt_token_sha256"),
    mqttTokenCreatedAt: timestamp("mqtt_token_created_at", { withTimezone: true }),
    // Pairing: a 6-digit code typed on zc8's /dji page inside Pilot 2 (10 minutes, once).
    pairCode: text("pair_code"),
    pairCodeExpiresAt: timestamp("pair_code_expires_at", { withTimezone: true }),
    // Live state from the DJI bridge.
    onlineAt: timestamp("online_at", { withTimezone: true }),
    lastPosition: jsonb("last_position").$type<DronePosition | null>(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    // Live video (phase 2): its camera (security.cameras kind "drone", pushed by Pilot 2 to the
    // gateway's pub/{camera}), what Pilot 2 can stream (live_capacity from its state topic), what it
    // streams now (live_status) and the last live command sent through the bridge and its outcome.
    cameraId: uuid("camera_id").references(() => streams.id, { onDelete: "set null" }),
    liveCapacity: jsonb("live_capacity").$type<LiveCapacity | null>(),
    liveStatus: jsonb("live_status").$type<LiveStatus[] | null>(),
    liveCommand: jsonb("live_command").$type<LiveCommand | null>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("drones_aircraft_org_idx").on(t.organizationId),
    unique("drones_aircraft_sn_key").on(t.organizationId, t.aircraftSn),
    unique("drones_aircraft_pair_code_key").on(t.pairCode),
    foreignKey({ name: "drones_aircraft_team_same_org_fk", columns: [t.organizationId, t.teamId], foreignColumns: [team.organizationId, team.id] }),
  ],
);

export const flights = dronesSchema.table(
  "flights",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    aircraftId: uuid("aircraft_id").notNull().references(() => aircraft.id, { onDelete: "cascade" }),
    // planned (authorization recorded before takeoff) | flying | done
    status: text("status").$type<"planned" | "flying" | "done">().notNull().default("flying"),
    startedAt: timestamp("started_at", { withTimezone: true }),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    track: jsonb("track").$type<TrackPoint[]>().notNull().default([]),
    distanceM: doublePrecision("distance_m"),
    maxElevationM: doublePrecision("max_elevation_m"),
    batteryStart: doublePrecision("battery_start"),
    batteryEnd: doublePrecision("battery_end"),
    homeLat: doublePrecision("home_lat"),
    homeLng: doublePrecision("home_lng"),
    routeId: uuid("route_id"),
    authorization: jsonb("authorization").$type<FlightAuthorization>().notNull().default({}),
    notes: text("notes"),
    createdBy: uuid("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("drones_flights_aircraft_idx").on(t.aircraftId, t.startedAt)],
);

export const routes = dronesSchema.table(
  "routes",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    teamId: uuid("team_id").references(() => team.id, { onDelete: "set null" }),
    name: text("name").notNull(),
    model: text("model").notNull().default("matrice4_t"),
    // Defaults for every waypoint (each may override): height above takeoff (m), speed (m/s).
    heightM: doublePrecision("height_m").notNull().default(60),
    speedMs: doublePrecision("speed_ms").notNull().default(8),
    // What the aircraft does after the last waypoint: goHome | autoLand | noAction (hover).
    finish: text("finish").$type<"goHome" | "autoLand" | "noAction">().notNull().default("goHome"),
    waypoints: jsonb("waypoints").$type<Waypoint[]>().notNull().default([]),
    // Starred in DJI Pilot 2's route library.
    favorited: boolean("favorited").notNull().default(false),
    createdBy: uuid("created_by").references(() => user.id, { onDelete: "set null" }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    version: integer("version").notNull().default(1),
  },
  (t) => [index("drones_routes_org_idx").on(t.organizationId)],
);

// The DJI WPML codes of an aircraft model and its camera (droneEnumValue/droneSubEnumValue,
// payloadEnumValue/payloadPositionIndex) -- not published for the Matrice 4 series, so learned per
// org from a route made on the controller (DJI Pilot 2 exports a KMZ that carries them).
export const modelCodes = dronesSchema.table(
  "model_codes",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    model: text("model").notNull(),
    droneEnum: integer("drone_enum").notNull(),
    droneSubEnum: integer("drone_sub_enum"),
    payloadEnum: integer("payload_enum"),
    payloadPosition: integer("payload_position").notNull().default(0),
    learnedAt: timestamp("learned_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique("drones_model_codes_key").on(t.organizationId, t.model)],
);

export type Aircraft = typeof aircraft.$inferSelect;
export type Flight = typeof flights.$inferSelect;
export type Route = typeof routes.$inferSelect;
