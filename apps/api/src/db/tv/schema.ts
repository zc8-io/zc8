// Cameras app (DECISIONS.md D27; an org app since D43): the org's cameras -- a lobby live stream, a
// lab's view, the Security team's video wall. Like devices, a camera is everyone's who uses the app
// (visibility "org") unless restricted to its team ("team": that team's members and org
// owners/admins only). A camera whose analytics produce data (people counted, plates read) has that
// data on a registry device, linked by device_id: video here, readings in Devices/maps/alerts.
// A camera is
// either a browser-playable URL -- HLS (.m3u8), MJPEG, a JPEG snapshot refreshed every N seconds,
// an embeddable player page -- returned only to members allowed to use the app, or (D32) an RTSP
// source ("rtsp") that the platform's MediaMTX gateway pulls on demand and serves as WebRTC (WHEP,
// sub-second) with LL-HLS as fallback. An RTSP source URL carries the camera's credentials: it is
// stored encrypted (source_enc, SECRETS_KEY) and never returned; `url` then holds it without them.
import { sql } from "drizzle-orm";
import { boolean, doublePrecision, index, integer, pgSchema, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { organization, team } from "../auth/schema";
import { assets, devices } from "../schema";
import { tvAgents } from "./agents";
import { jsonb } from "../jsonb";

// D75: schema "tv" (was "security"), the TVs app: every stream the zctv-agents carry. TS names (cameras,
// videoEndpoints, cameraShares) predate it; tables: streams, endpoints, stream_shares.
export const tvSchema = pgSchema("tv");

// Kinds people add in the Cameras app.
// "srt" (D78): an encoder / OBS / vMix / remote site pushes it over SRT to a ZCTV agent's pub/{stream};
// played like "rtsp". Its `url` is empty: the publish link comes from GET .../tvs/:id/srt.
export const STREAM_KINDS = ["hls", "mjpeg", "snapshot", "embed", "rtsp", "srt"] as const;
// + "drone": an aircraft's camera, created by the Drones app (D54): DJI Pilot 2 pushes its live video
// (RTMP) to the gateway's pub/{camera} path; played like "rtsp" (WebRTC/HLS through the gateway).
export type StreamKind = (typeof STREAM_KINDS)[number] | "drone";

export const streams = tvSchema.table(
  "streams",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    teamId: uuid("team_id").references(() => team.id, { onDelete: "cascade" }), // the team that runs it; null = the org (D43)
    visibility: text("visibility").$type<"org" | "team">().notNull().default("org"),
    // The registry device carrying this camera's data (people count, ...); null = video only.
    deviceId: uuid("device_id").references(() => devices.id, { onDelete: "set null" }),
    name: text("name").notNull(),
    location: text("location"),
    assetId: uuid("asset_id").references(() => assets.id, { onDelete: "set null" }),
    // Where it sits on the sensor map's cameras layer (placed by dragging it on the map).
    lat: doublePrecision("lat"),
    lng: doublePrecision("lng"),
    kind: text("kind").$type<StreamKind>().notNull(),
    url: text("url").notNull(),
    sourceEnc: text("source_enc"),
    // kind "rtsp": the video gateway that pulls it (null = automatic: the org's own, else a shared
    // one -- src/media/gateways.ts).
    agentId: uuid("agent_id").references(() => tvAgents.id, { onDelete: "set null" }),
    snapshotIntervalSec: integer("snapshot_interval_sec").notNull().default(5),
    enabled: boolean("enabled").notNull().default(true),
    sort: integer("sort").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("cameras_team_idx").on(table.teamId)],
);

// How zc8 reaches a camera or recorder device (D71): address, ports, login. One row per camera/recorder
// device (a recorder's channel devices use their recorder's). The password is encrypted (SECRETS_KEY) and
// never returned; the gateway's RTSP source (cameras.source_enc) is built from this + the model's profile.
export const tvEndpoints = tvSchema.table("endpoints", {
  deviceId: uuid("device_id")
    .primaryKey()
    .references(() => devices.id, { onDelete: "cascade" }),
  organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
  host: text("host").notNull(),
  rtspPort: integer("rtsp_port").notNull().default(554),
  httpPort: integer("http_port").notNull().default(80),
  username: text("username"),
  passwordEnc: text("password_enc"),
  // What the device said about itself when last read (model, serial, MAC, firmware) -- for people.
  info: jsonb<Record<string, string>>("info"),
  infoAt: timestamp("info_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

// Share links of a camera (D66): anyone with the link watches it live -- view only, no zc8 account,
// no other cameras. 48-hex token, stored as sha256 (shown once); each link expires or is revoked on
// its own, and counts its last use. Public page /v/{token}; API /api/public/camera-shares/{token}.
export const streamShares = tvSchema.table(
  "stream_shares",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    streamId: uuid("stream_id").notNull().references(() => streams.id, { onDelete: "cascade" }),
    tokenSha256: text("token_sha256").notNull().unique(),
    label: text("label"),
    createdBy: text("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    // null = until revoked.
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  },
  (t) => [index("camera_shares_camera_idx").on(t.streamId)],
);
