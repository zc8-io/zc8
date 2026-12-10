// Facilities app (DECISIONS.md D44): any member of the org reports a problem in the buildings or the
// grounds (a leak, a burnt-out lamp, something broken); the facilities team triages it, turns it
// into work orders for its technicians, and closes it -- each request a pin on the sensor map.
//
//   settings     -- per org: numbering (SR-000123 / WO-000123), the SLA per priority (hours to
//                   respond and to resolve) and how long a resolved request stays green on the map.
//   requests     -- what someone reported (the "service request" / ticket): where (map point and/or
//                   a registry asset -- building, floor, room), what, how urgent, its state.
//   work_orders  -- the work it takes, each for one technician (a request may need several:
//                   plumber + painter). Their states roll up into the request's (workflow.ts).
//   events       -- the request's history, append-only: created, triaged, assigned, started,
//                   held, completed, comments, reopened, confirmed...
//   photos       -- pictures of the problem (reported) and of the work (before/after), bytea.
import { sql } from "drizzle-orm";
import { doublePrecision, foreignKey, index, integer, jsonb, pgSchema, primaryKey, smallint, text, timestamp, unique, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { organization, team, user } from "../auth/schema";
import { bytea } from "../content/schema";
import { assets } from "../schema";
import type { Category, Priority, RequestStatus, WorkOrderStatus } from "../../facilities/workflow";

export const facilitiesSchema = pgSchema("facilities");

export type SlaHours = Record<Priority, { respond: number; resolve: number }>;

export const settings = facilitiesSchema.table(
  "settings",
  {
    organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    requestPrefix: text("request_prefix").notNull().default("SR-"),
    nextRequest: integer("next_request").notNull().default(1),
    workOrderPrefix: text("work_order_prefix").notNull().default("WO-"),
    nextWorkOrder: integer("next_work_order").notNull().default(1),
    // How long a resolved request stays on the map as a green pin.
    resolvedVisibleHours: integer("resolved_visible_hours").notNull().default(72),
    // null = the defaults in workflow.ts (DEFAULT_SLA).
    sla: jsonb("sla").$type<SlaHours>(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ name: "facilities_settings_pkey", columns: [t.organizationId] })],
);

export const requests = facilitiesSchema.table(
  "requests",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    code: text("code").notNull(),
    title: text("title").notNull(),
    description: text("description").notNull().default(""),
    category: text("category").$type<Category>().notNull().default("other"),
    priority: text("priority").$type<Priority>().notNull().default("medium"),
    status: text("status").$type<RequestStatus>().notNull().default("new"),
    // Where: a point on the map, and/or the registry asset (building/floor/room) it's in.
    lat: doublePrecision("lat"),
    lng: doublePrecision("lng"),
    assetId: uuid("asset_id"),
    locationText: text("location_text"),
    requesterId: uuid("requester_id").references(() => user.id, { onDelete: "set null" }),
    // The team handling it (a facilities team's view); null = whoever manages the app.
    teamId: uuid("team_id").references(() => team.id, { onDelete: "set null" }),
    duplicateOf: uuid("duplicate_of"),
    // SLA targets, from the priority when it's set (workflow.ts slaTargets).
    respondBy: timestamp("respond_by", { withTimezone: true }),
    resolveBy: timestamp("resolve_by", { withTimezone: true }),
    respondedAt: timestamp("responded_at", { withTimezone: true }),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    closedAt: timestamp("closed_at", { withTimezone: true }),
    // The requester's verdict when confirming the fix (1-5) and what they said.
    rating: smallint("rating"),
    feedback: text("feedback"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("facilities_requests_org_id_key").on(t.organizationId, t.id),
    uniqueIndex("facilities_requests_code_key").on(t.organizationId, t.code),
    index("facilities_requests_status_idx").on(t.organizationId, t.status),
    index("facilities_requests_requester_idx").on(t.requesterId),
    foreignKey({ name: "facilities_requests_asset_same_org_fk", columns: [t.organizationId, t.assetId], foreignColumns: [assets.organization_id, assets.id] }), // ON DELETE SET NULL (asset_id): in the migration
    foreignKey({ name: "facilities_requests_team_same_org_fk", columns: [t.organizationId, t.teamId], foreignColumns: [team.organizationId, team.id] }),
    foreignKey({ name: "facilities_requests_duplicate_same_org_fk", columns: [t.organizationId, t.duplicateOf], foreignColumns: [t.organizationId, t.id] }),
  ],
);

export const workOrders = facilitiesSchema.table(
  "work_orders",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    requestId: uuid("request_id").notNull(),
    code: text("code").notNull(),
    title: text("title").notNull(),
    instructions: text("instructions").notNull().default(""),
    status: text("status").$type<WorkOrderStatus>().notNull().default("open"),
    priority: text("priority").$type<Priority>().notNull().default("medium"),
    assigneeId: uuid("assignee_id").references(() => user.id, { onDelete: "set null" }),
    scheduledFor: timestamp("scheduled_for", { withTimezone: true }),
    dueAt: timestamp("due_at", { withTimezone: true }),
    holdReason: text("hold_reason"),
    startedAt: timestamp("started_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    // Close-out: what was done, why it failed, time on the job and parts used.
    resolution: text("resolution"),
    cause: text("cause"),
    laborMinutes: integer("labor_minutes"),
    parts: text("parts"),
    createdBy: uuid("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("facilities_work_orders_code_key").on(t.organizationId, t.code),
    index("facilities_work_orders_request_idx").on(t.requestId),
    index("facilities_work_orders_assignee_idx").on(t.assigneeId, t.status),
    foreignKey({ name: "facilities_work_orders_request_same_org_fk", columns: [t.organizationId, t.requestId], foreignColumns: [requests.organizationId, requests.id] }).onDelete("cascade"),
  ],
);

export const events = facilitiesSchema.table(
  "events",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    requestId: uuid("request_id").notNull(),
    workOrderId: uuid("work_order_id").references(() => workOrders.id, { onDelete: "set null" }),
    kind: text("kind").notNull(),
    fromStatus: text("from_status"),
    toStatus: text("to_status"),
    note: text("note"),
    userId: uuid("user_id").references(() => user.id, { onDelete: "set null" }),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("facilities_events_request_idx").on(t.requestId, t.at),
    foreignKey({ name: "facilities_events_request_same_org_fk", columns: [t.organizationId, t.requestId], foreignColumns: [requests.organizationId, requests.id] }).onDelete("cascade"),
  ],
);

export const PHOTO_STAGES = ["report", "before", "after"] as const;
export type PhotoStage = (typeof PHOTO_STAGES)[number];

export const photos = facilitiesSchema.table(
  "photos",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    requestId: uuid("request_id").notNull(),
    workOrderId: uuid("work_order_id").references(() => workOrders.id, { onDelete: "set null" }),
    stage: text("stage").$type<PhotoStage>().notNull().default("report"),
    data: bytea("data").notNull(),
    mime: text("mime").notNull(),
    bytes: integer("bytes").notNull(),
    createdBy: uuid("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("facilities_photos_request_idx").on(t.requestId),
    foreignKey({ name: "facilities_photos_request_same_org_fk", columns: [t.organizationId, t.requestId], foreignColumns: [requests.organizationId, requests.id] }).onDelete("cascade"),
  ],
);

export type Request = typeof requests.$inferSelect;
export type WorkOrder = typeof workOrders.$inferSelect;
