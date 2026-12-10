// Generalized workplace-committee tracking (regulatory safety committees like Brazil's CIPA or
// Canada's JHSC, but also governance/ethics/culture/labor-relations committees any tenant might
// run) -- the SaaS generalization of the single-tenant, CIPA-only src/db/cipa/schema.ts.
// Deliberately NOT a replacement for that module yet: it has live production data and no
// organizationId column at all, and migrating it into this shape is a separate decision (see
// apps/api/README.md's "CIPA (Postgres)" section for how that kind of existing-data migration
// gets handled once it's actually decided). This lives in its own `committees` Postgres schema,
// in the SAME database as the registry (DATABASE_URL) -- unlike CIPA's one-database-per-concept
// model, multi-tenant SaaS data conventionally lives in one shared database with
// organization_id as the isolation column, not a database per tenant or per domain.
//
// organizationId/userId are real FKs into auth.organization/auth.user (src/db/auth/schema.ts)
// now that Better Auth is actually wired in -- same column type as before, no migration of
// existing data needed to add the constraint.
//
// category/typeCode/eventType/role/representation/status are all plain `text`, not Postgres
// enums -- same convention src/db/cipa/schema.ts already uses for severity/system, now doubly
// deliberate here: a SaaS can't hardcode a finite enum of every jurisdiction's committee-type
// codes (CIPA is Brazil-specific, JHSC is Canada-specific) or every tenant's custom committee
// categories without a migration every time one's added. Validate the well-known values at the
// application layer (see the exported const arrays below) -- the DB stays open to new ones.
import { sql } from "drizzle-orm";
import { boolean, date, foreignKey, index, integer, pgSchema, primaryKey, text, timestamp, unique, uuid } from "drizzle-orm/pg-core";
import { jsonb } from "../jsonb";
import { relations } from "drizzle-orm/relations";
import { projects } from "../projects/schema";
import { organization, user } from "../auth/schema";

export const committees = pgSchema("committees");

// Well-known values for the open-ended `text` columns below -- exported for app-layer
// validation/autocomplete. The `| (string & {})` escape hatch keeps literal-type autocomplete
// in editors while still accepting any string, since the column itself isn't constrained.
export const COMMITTEE_CATEGORIES = [
  "health_and_safety",
  "governance_ethics",
  "corporate_culture",
  "labor_relations",
] as const;
export type CommitteeCategory = (typeof COMMITTEE_CATEGORIES)[number] | (string & {});

export const COMMITTEE_TYPE_CODES = [
  "CIPA", // Brazil
  "JHSC", // Canada
  "FIRE_BRIGADE",
  "ERGONOMICS",
  "ETHICS_COMMITTEE",
  "DEI_COMMITTEE",
] as const;
export type CommitteeTypeCode = (typeof COMMITTEE_TYPE_CODES)[number] | (string & {});

export const COMMITTEE_EVENT_TYPES = [
  "regular_meeting",
  "extraordinary_meeting",
  "workplace_inspection",
  "risk_audit",
  "campaign_sipat", // SIPAT is Brazil-specific (CIPA's annual accident-prevention week)
] as const;
export type CommitteeEventType = (typeof COMMITTEE_EVENT_TYPES)[number] | (string & {});

// These four are genuinely bounded, jurisdiction-agnostic sets -- still plain `text` at the DB
// level (house convention), but the exported type is the strict union with no string escape
// hatch, since there's no expected need for a tenant to introduce a novel value.
export const COMMITTEE_MEMBER_ROLES = ["chairperson", "vice_chair", "secretary", "member"] as const;
export type CommitteeMemberRole = (typeof COMMITTEE_MEMBER_ROLES)[number];

export const COMMITTEE_MEMBER_REPRESENTATIONS = ["elected", "appointed", "volunteer"] as const;
export type CommitteeMemberRepresentation = (typeof COMMITTEE_MEMBER_REPRESENTATIONS)[number];

export const COMMITTEE_EVENT_STATUSES = ["scheduled", "in_progress", "completed", "cancelled"] as const;
export type CommitteeEventStatus = (typeof COMMITTEE_EVENT_STATUSES)[number];

export const COMMITTEE_EVENT_ATTENDEE_STATUSES = ["pending", "confirmed", "absent", "excused"] as const;
export type CommitteeEventAttendeeStatus = (typeof COMMITTEE_EVENT_ATTENDEE_STATUSES)[number];

// A locale map, e.g. {"en": "Joint Health & Safety Committee", "pt": "CIPA"} -- native i18n
// without a separate translations table, same reasoning jsonb is used for asset_coords in
// src/db/schema.ts: this data has no independent existence outside its parent row.
type LocaleMap = Record<string, string>;

export const workplaceCommittees = committees.table(
  "workplace_committees",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    // Null (the default/common case) means this committee applies org-wide -- e.g. IMT's one
    // campus CIPA. Set only if a specific project/team needs its own: e.g. racing running a
    // small safety group distinct from the campus-wide one. References projects.id (not Better
    // Auth's team id directly) because `projects` is the table that actually exists in this
    // database -- see src/db/projects/schema.ts for why its id already IS the team id.
    teamId: uuid("team_id").references(() => projects.id),
    category: text("category").$type<CommitteeCategory>().notNull(),
    typeCode: text("type_code").$type<CommitteeTypeCode>().notNull(),
    displayName: jsonb("display_name").$type<LocaleMap>().notNull(),
    isActive: boolean("is_active").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    // The actual filter predicate behind getCommitteeEventsByCategory (src/committees/db.ts) --
    // "every committee of category X within org Y" -- plus the general "all committees for
    // this org" lookup as a prefix of the same index.
    index("workplace_committees_org_category_idx").on(table.organizationId, table.category),
    // Target of the composite same-org FKs from the CIPA tables below.
    unique("workplace_committees_org_id_key").on(table.organizationId, table.id),
  ],
);

export const committeeMembers = committees.table(
  "committee_members",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    committeeId: uuid("committee_id")
      .notNull()
      .references(() => workplaceCommittees.id),
    userId: uuid("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    role: text("role").$type<CommitteeMemberRole>().notNull(),
    representation: text("representation").$type<CommitteeMemberRepresentation>().notNull(),
    mandateStartDate: date("mandate_start_date").notNull(),
    mandateEndDate: date("mandate_end_date"), // null while the mandate is still active
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("committee_members_committee_idx").on(table.committeeId),
    index("committee_members_user_idx").on(table.userId),
  ],
);

export const committeeEvents = committees.table(
  "committee_events",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    committeeId: uuid("committee_id")
      .notNull()
      .references(() => workplaceCommittees.id),
    eventType: text("event_type").$type<CommitteeEventType>().notNull(),
    title: jsonb("title").$type<LocaleMap>().notNull(),
    description: jsonb("description").$type<LocaleMap>(),
    scheduledAt: timestamp("scheduled_at", { withTimezone: true }).notNull(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    status: text("status").$type<CommitteeEventStatus>().notNull().default("scheduled"),
    // Official meeting minutes / audit log (atas de reunião) -- free text, filled in after the
    // event, not i18n'd (it's a record of what was actually said, not UI copy to translate).
    eventNotes: text("event_notes"),
    attachments: jsonb("attachments").$type<{ name: string; url: string }[]>().notNull().default([]),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("committee_events_committee_idx").on(table.committeeId)],
);

export const committeeEventAttendees = committees.table(
  "committee_event_attendees",
  {
    eventId: uuid("event_id")
      .notNull()
      .references(() => committeeEvents.id),
    userId: uuid("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    status: text("status").$type<CommitteeEventAttendeeStatus>().notNull().default("pending"),
    // Digital sign-off timestamp on the meeting minutes, for audit-trail compliance -- null
    // until the attendee actually signs.
    signedAt: timestamp("signed_at", { withTimezone: true }),
  },
  (table) => [
    primaryKey({ columns: [table.eventId, table.userId], name: "committee_event_attendees_pkey" }),
    // The composite PK above only serves eventId-led lookups efficiently ("who attended this
    // event") -- this covers the other direction ("which events is this user invited to").
    index("committee_event_attendees_user_idx").on(table.userId),
  ],
);

export const workplaceCommitteesRelations = relations(workplaceCommittees, ({ many }) => ({
  members: many(committeeMembers),
  events: many(committeeEvents),
}));

export const committeeMembersRelations = relations(committeeMembers, ({ one }) => ({
  committee: one(workplaceCommittees, {
    fields: [committeeMembers.committeeId],
    references: [workplaceCommittees.id],
  }),
}));

export const committeeEventsRelations = relations(committeeEvents, ({ one, many }) => ({
  committee: one(workplaceCommittees, {
    fields: [committeeEvents.committeeId],
    references: [workplaceCommittees.id],
  }),
  attendees: many(committeeEventAttendees),
}));

export const committeeEventAttendeesRelations = relations(committeeEventAttendees, ({ one }) => ({
  event: one(committeeEvents, {
    fields: [committeeEventAttendees.eventId],
    references: [committeeEvents.id],
  }),
}));

// ── Safety-committee records (the former single-tenant CIPA database, DECISIONS.md D8) ─────────
// What src/safety/db.ts serves the safety app and the lobby TV panels: incidents per "system"
// (work accidents | public/visitor incidents), monthly work KPIs, visitor incident categories.
// Each row belongs to one committee (and its org -- composite same-org FKs), so any tenant can run
// its own safety committee with the same app. legacy_cipa_id maps rows imported from the old CIPA
// database (scripts/migrate-cipa.ts), keeping that import idempotent.

export const SAFETY_SYSTEMS = ["work", "public"] as const;
export type SafetySystem = (typeof SAFETY_SYSTEMS)[number];

export const committeeIncidents = committees.table(
  "committee_incidents",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    committeeId: uuid("committee_id").notNull(),
    system: text("system").$type<SafetySystem>().notNull(),
    year: integer("year").notNull(),
    month: integer("month").notNull(),
    day: integer("day").notNull(),
    severity: text("severity").$type<"red" | "yellow">().notNull(),
    type: text("type"),
    category: text("category"),
    description: text("description").notNull().default(""),
    notes: text("notes").notNull().default(""),
    legacyCipaId: integer("legacy_cipa_id").unique(),
    createdBy: uuid("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("committee_incidents_lookup_idx").on(table.committeeId, table.system, table.year, table.month),
    foreignKey({
      name: "committee_incidents_committee_same_org_fk",
      columns: [table.organizationId, table.committeeId],
      foreignColumns: [workplaceCommittees.organizationId, workplaceCommittees.id],
    }).onDelete("cascade"),
  ],
);

export const committeeWorkKpis = committees.table(
  "committee_work_kpis",
  {
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    committeeId: uuid("committee_id").notNull(),
    year: integer("year").notNull(),
    month: integer("month").notNull(),
    manHours: integer("man_hours").notNull().default(0),
    lostDays: integer("lost_days").notNull().default(0),
  },
  (table) => [
    primaryKey({ columns: [table.committeeId, table.year, table.month], name: "committee_work_kpis_pkey" }),
    foreignKey({
      name: "committee_work_kpis_committee_same_org_fk",
      columns: [table.organizationId, table.committeeId],
      foreignColumns: [workplaceCommittees.organizationId, workplaceCommittees.id],
    }).onDelete("cascade"),
  ],
);

export const committeePublicCategories = committees.table(
  "committee_public_categories",
  {
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    committeeId: uuid("committee_id").notNull(),
    key: text("key").notNull(),
    name: text("name").notNull(),
    color: text("color").notNull(),
    sortOrder: integer("sort_order").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.committeeId, table.key], name: "committee_public_categories_pkey" }),
    foreignKey({
      name: "committee_public_categories_committee_same_org_fk",
      columns: [table.organizationId, table.committeeId],
      foreignColumns: [workplaceCommittees.organizationId, workplaceCommittees.id],
    }).onDelete("cascade"),
  ],
);

export type WorkplaceCommittee = typeof workplaceCommittees.$inferSelect;
export type NewWorkplaceCommittee = typeof workplaceCommittees.$inferInsert;

export type CommitteeMember = typeof committeeMembers.$inferSelect;
export type NewCommitteeMember = typeof committeeMembers.$inferInsert;

export type CommitteeEvent = typeof committeeEvents.$inferSelect;
export type NewCommitteeEvent = typeof committeeEvents.$inferInsert;

export type CommitteeEventAttendee = typeof committeeEventAttendees.$inferSelect;
export type NewCommitteeEventAttendee = typeof committeeEventAttendees.$inferInsert;

// Public links to the Safety app's lobby panels (D76): anyone with /s/{token} sees that one panel (work
// or public), live from the committee, no login. Only the token's SHA-256 is stored; shown once. The
// panels belong to the Safety app -- kiosk dashboards no longer carry them; a kiosk shows the panel page.
export const SAFETY_PANELS = ["work", "public"] as const;
export const panelShares = committees.table(
  "panel_shares",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    system: text("system").$type<(typeof SAFETY_PANELS)[number]>().notNull(),
    tokenSha256: text("token_sha256").notNull().unique(),
    label: text("label"),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdBy: uuid("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("panel_shares_org_idx").on(table.organizationId)],
);
