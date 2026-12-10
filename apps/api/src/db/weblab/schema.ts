// WebLab app (DECISIONS.md D36): real experiments a team runs remotely -- a water tank level loop, a
// stepper motor, a thermal chamber. One person controls a rig at a time (a control session); others
// queue, watch live, or (public rigs) watch through a share link without signing in.
//
//   rigs      -- one experiment: its kind (src/weblab/kinds.ts: parameters, limits, safe state),
//                who may watch and queue for control (audience), the applied parameters, camera
//   sessions  -- the control queue and its history: queued -> active -> ended. At most one active
//                per rig. Activating a session bumps the rig's epoch; every command carries it and
//                the rig ignores older epochs, so nothing from a revoked controller lands late.
//   commands  -- every parameter change sent to a rig (audit + the live command log)
import { sql } from "drizzle-orm";
import { boolean, doublePrecision, foreignKey, index, integer, pgSchema, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { organization, team, user } from "../auth/schema";
import { devices } from "../schema";
import { streams } from "../tv/schema";
import { jsonb } from "../jsonb";

export const weblabSchema = pgSchema("weblab");

export const RIG_KINDS = ["tank", "stepper", "thermal"] as const;
export type RigKind = (typeof RIG_KINDS)[number];
// "team": the team's members (+ org owners/admins). "org": every member of the org (students).
export const RIG_AUDIENCES = ["team", "org"] as const;
export type RigAudience = (typeof RIG_AUDIENCES)[number];
// "sim": simulated in apps/api (src/weblab/sim.ts). "device": a registry device (ESP32 over NATS).
export const RIG_DRIVERS = ["sim", "device"] as const;
export type RigDriver = (typeof RIG_DRIVERS)[number];

export const rigs = weblabSchema.table(
  "rigs",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    teamId: uuid("team_id").references(() => team.id, { onDelete: "cascade" }), // the team that runs it; null = the org (D43)
    name: text("name").notNull(),
    description: text("description"),
    kind: text("kind").$type<RigKind>().notNull(),
    audience: text("audience").$type<RigAudience>().notNull().default("team"),
    driver: text("driver").$type<RigDriver>().notNull().default("sim"),
    deviceId: uuid("device_id"),
    // Minutes of control per session; the lead can extend a running one.
    sessionMinutes: integer("session_minutes").notNull().default(10),
    // Parameters last applied to the rig (validated by its kind), and the session epoch counter.
    params: jsonb<Record<string, unknown>>("params").notNull().default({}),
    epoch: integer("epoch").notNull().default(0),
    // A camera of the org's Cameras app (D27; RTSP ones play over WebRTC, D32) -- watched through
    // this rig's own access, so students and public viewers don't need the Cameras app ...
    cameraId: uuid("camera_id").references(() => streams.id, { onDelete: "set null" }),
    // ... or a direct browser-playable URL: hls | mjpeg | snapshot | embed.
    cameraKind: text("camera_kind"),
    cameraUrl: text("camera_url"),
    // Public watch link: sha256 of a 48-hex token (shown once); null = not public.
    publicTokenSha256: text("public_token_sha256"),
    enabled: boolean("enabled").notNull().default(true),
    sort: integer("sort").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("weblab_rigs_team_idx").on(table.teamId),
    uniqueIndex("weblab_rigs_public_token_key").on(table.publicTokenSha256),
    foreignKey({ name: "weblab_rigs_team_same_org_fk", columns: [table.organizationId, table.teamId], foreignColumns: [team.organizationId, team.id] }).onDelete("cascade"),
    foreignKey({ name: "weblab_rigs_device_same_org_fk", columns: [table.organizationId, table.deviceId], foreignColumns: [devices.organization_id, devices.id] }),
  ],
);

export const SESSION_STATUSES = ["queued", "active", "ended"] as const;
export type SessionStatus = (typeof SESSION_STATUSES)[number];
export type EndReason = "released" | "expired" | "revoked" | "passed" | "left" | "removed";

export const sessions = weblabSchema.table(
  "sessions",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    rigId: uuid("rig_id").notNull().references(() => rigs.id, { onDelete: "cascade" }),
    userId: uuid("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
    status: text("status").$type<SessionStatus>().notNull().default("queued"),
    // Queue order (smaller first); a lead reordering the queue rewrites these.
    position: doublePrecision("position").notNull(),
    epoch: integer("epoch"),
    requestedAt: timestamp("requested_at", { withTimezone: true }).notNull().defaultNow(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    endReason: text("end_reason").$type<EndReason>(),
    // Who granted (null = the queue advanced on its own) / who ended it (null = the user or the clock).
    grantedBy: uuid("granted_by").references(() => user.id, { onDelete: "set null" }),
    endedBy: uuid("ended_by").references(() => user.id, { onDelete: "set null" }),
  },
  (table) => [
    index("weblab_sessions_rig_idx").on(table.rigId, table.status),
    uniqueIndex("weblab_sessions_one_active").on(table.rigId).where(sql`status = 'active'`),
    uniqueIndex("weblab_sessions_one_open_per_user").on(table.rigId, table.userId).where(sql`status in ('queued', 'active')`),
  ],
);

export const commands = weblabSchema.table(
  "commands",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    rigId: uuid("rig_id").notNull().references(() => rigs.id, { onDelete: "cascade" }),
    sessionId: uuid("session_id").references(() => sessions.id, { onDelete: "set null" }),
    // null = the platform itself (safe state when a session ends).
    userId: uuid("user_id").references(() => user.id, { onDelete: "set null" }),
    epoch: integer("epoch").notNull(),
    change: jsonb<Record<string, unknown>>("change").notNull(),
    // applied: the rig confirmed it. sent: handed to NATS, no reply yet. failed: refused / timed out.
    status: text("status").$type<"applied" | "sent" | "failed">().notNull(),
    error: text("error"),
    latencyMs: integer("latency_ms"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("weblab_commands_rig_idx").on(table.rigId, table.createdAt)],
);

export type Rig = typeof rigs.$inferSelect;
export type Session = typeof sessions.$inferSelect;
