// Fine-grained resource grants -- orthogonal to org/team/project. Those answer "can this
// person open this app at all" (coarse, module-level); this answers "which specific sensor/
// asset can they actually see once they're in it." A student isn't a member of any team at all
// and still needs a narrow, specific slice of sensor data; the student secretary needs a
// different narrow slice. Visibility (nav) and data access (this table) are separate concerns.
//
// Real foreign keys into assets/sensors (src/db/schema.ts) and now auth.organization
// (src/db/auth/schema.ts, Better Auth is wired in) -- subjectId stays unconstrained below since
// it's polymorphic (a role name, a user id, or a team id depending on subjectKind), which no
// single FK can express.
//
// assetId and sensorId are both nullable; exactly one should be set per row (an asset-level
// grant or a single-sensor grant), enforced at the application layer, not a DB CHECK constraint
// -- consistent with this codebase not using CHECK constraints anywhere else (src/db/schema.ts's
// own asset_id/device_id overrides follow the same "trust the app layer" convention).
//
// An asset-level grant cascades to every descendant asset (src/db/schema.ts's parent_asset_id
// tree) and every sensor attached anywhere in that subtree -- see src/access/db.ts's
// canSubjectAccessSensor for the recursive walk that makes that cascade actually happen.
import { jsonb } from "../jsonb";
import { sql } from "drizzle-orm";
import { index, pgSchema, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { assets, sensors } from "../schema";
import { organization } from "../auth/schema";

export const access = pgSchema("access");

export const RESOURCE_GRANT_SUBJECT_KINDS = ["role", "user", "team"] as const;
export type ResourceGrantSubjectKind = (typeof RESOURCE_GRANT_SUBJECT_KINDS)[number];

export const RESOURCE_GRANT_PERMISSIONS = ["view", "edit"] as const;
export type ResourceGrantPermission = (typeof RESOURCE_GRANT_PERMISSIONS)[number];

export const resourceGrants = access.table(
  "resource_grants",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    // "role" -- a named role like "student" or "student_secretary", not tied to any one team.
    // "user" -- a single Better Auth user id, for a one-off grant.
    // "team" -- a projects.id (= a Better Auth team id), granting everyone on that team.
    subjectKind: text("subject_kind").$type<ResourceGrantSubjectKind>().notNull(),
    subjectId: text("subject_id").notNull(),
    assetId: uuid("asset_id").references(() => assets.id),
    sensorId: uuid("sensor_id").references(() => sensors.id),
    permission: text("permission").$type<ResourceGrantPermission>().notNull().default("view"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("resource_grants_subject_idx").on(table.organizationId, table.subjectKind, table.subjectId),
    index("resource_grants_asset_idx").on(table.assetId),
    index("resource_grants_sensor_idx").on(table.sensorId),
  ],
);

export type ResourceGrant = typeof resourceGrants.$inferSelect;
export type NewResourceGrant = typeof resourceGrants.$inferInsert;

// Org API keys for external platforms (DECISIONS.md D48): `zk1_{id 32-hex}_{secret}`, shown once,
// only the secret's sha256 stored. Scopes: "read" (devices, latest values, history), "stream"
// (live readings over SSE), "commands" (send commands, read their status). Revocable, optional expiry.
// lake (D89/D90): SQL over the org's data lake and Parquet downloads (POST /api/v1/lake/sql).
// video (D90): 10-minute play links for one stream (GET /api/v1/streams/:id/play) -- WebRTC, HLS, RTSP, SRT.
export const API_KEY_SCOPES = ["read", "stream", "commands", "lake", "video"] as const;
export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];

export const apiKeys = access.table(
  "api_keys",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    secretSha256: text("secret_sha256").notNull(),
    scopes: text("scopes").notNull(), // comma-separated ApiKeyScope
    // D90: "secret" (zk1_, servers) | "publishable" (zpk1_, browser apps: read/stream only, origins + devices below)
    kind: text("kind").$type<"secret" | "publishable">().notNull().default("secret"),
    origins: text("origins"), // publishable: comma-separated exact origins (https://app.example.com)
    deviceIds: jsonb("device_ids").$type<string[] | null>(), // publishable: null = every device of the org
    createdBy: uuid("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (t) => [index("api_keys_org_idx").on(t.organizationId)],
);
