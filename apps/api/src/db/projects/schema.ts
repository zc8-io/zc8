// Tenancy metadata around Better Auth's organization/team (src/db/auth/schema.ts) -- the
// product-facing companions a generic "team"/"organization" row has no room for. See
// apps/docs/src/content/docs/engineering/architecture.md §2-3 for the model.
//
// projects    -- 1:1 companion of auth.team (projects.id IS the team id): routing slug, display name.
// org_apps    -- apps an organization has installed (entitlement; plan-gated, see src/db/billing).
// team_apps   -- a team's access grant to an app (D43): role + scope. Org-scoped apps belong here
//                too: maintenance -> energy (whole org, manager).
// org_domains -- custom hostnames (zc8.example.com -> imt); zc8.io/{org} needs no row. Verified by a
//                DNS TXT record (DECISIONS.md D17) before the edge may issue a certificate for it.
// org_requests -- self-service "request an organization" (D16): pending until a platform admin
//                approves (the org is created, the requester becomes its owner) or rejects.
//
// "Apps" = UI features (maps, telemetry, safety, displays, ...), catalogued in code
// (@zc8/types' APP_CATALOG) -- app_slug is deliberately not an FK. Not to be confused with
// public.device_groups (src/db/schema.ts), zc8's former "applications": groups of devices.
//
// Every id is a UUIDv7 (platform identity rule); FKs into auth.* are uuid.
import { sql } from "drizzle-orm";
import { boolean, foreignKey, pgSchema, primaryKey, text, timestamp, unique, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import type { AppRole, GrantScope } from "@zc8/types";
import { jsonb } from "../jsonb";
import { organization, team, user } from "../auth/schema";

export const projectsSchema = pgSchema("projects");

type LocaleMap = Record<string, string>;

export const projects = projectsSchema.table(
  "projects",
  {
    // = the corresponding Better Auth team's id, not generated here.
    id: uuid("id")
      .primaryKey()
      .references(() => team.id, { onDelete: "cascade" }),
    // Denormalized from the team so RLS / a plain WHERE can filter this table alone.
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    // The URL segment -- /{org}/{slug}/... Unique per org, not globally.
    slug: text("slug").notNull(),
    displayName: jsonb("display_name").$type<LocaleMap>().notNull(),
    isActive: boolean("is_active").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique("projects_org_slug_key").on(table.organizationId, table.slug),
    // The denormalized organization_id can never disagree with the team's own.
    foreignKey({
      name: "projects_team_same_org_fk",
      columns: [table.organizationId, table.id],
      foreignColumns: [team.organizationId, team.id],
    }),
  ],
);

// Row existence = installed. A team can only use an app its org has installed.
export const orgApps = projectsSchema.table(
  "org_apps",
  {
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    appSlug: text("app_slug").notNull(),
    // Org-level settings of the installed app (e.g. Energy Center: contracted demand, tariff).
    config: jsonb<Record<string, unknown>>("config").notNull().default({}),
    installedAt: timestamp("installed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.organizationId, table.appSlug], name: "org_apps_pkey" })],
);

// Row existence = this team uses the app (was project_modules). Each row is an app *instance*: the
// app (a template in @zc8/types' APP_CATALOG -- maps, telemetry, safety, displays, ...)
// put to this team's purpose. label names the instance in navigation ("Telemetria do carro"),
// config holds instance settings the app reads (null/{} = the template's defaults). Org-scoped
// apps opened from a team carry ?team={slug} (D19): the org's one app, focused on this grant.
// role/scope = the grant (DECISIONS.md D43; @zc8/types APP_ROLES, GrantScope): what the
// team's members may do in the app, and which of the org's data the team's view shows.
export const teamApps = projectsSchema.table(
  "team_apps",
  {
    teamId: uuid("team_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    appSlug: text("app_slug").notNull(),
    label: text("label"),
    config: jsonb<Record<string, unknown>>("config").notNull().default({}),
    role: text("role").$type<AppRole>().notNull().default("viewer"),
    scope: jsonb<GrantScope>("scope").notNull().default({ kind: "org" }),
    enabledAt: timestamp("enabled_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.teamId, table.appSlug], name: "team_apps_pkey" })],
);

// White-label hostnames. Paths stay identical on a custom domain (zc8.example.com/imt/maps); the root
// redirects to the primary org and the theme comes from the org. Better Auth's trustedOrigins
// should read from here once there's more than one.
export const orgDomains = projectsSchema.table("org_domains", {
  id: uuid("id").primaryKey().default(sql`uuidv7()`),
  hostname: text("hostname").notNull().unique(),
  organizationId: uuid("organization_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" }),
  isPrimary: boolean("is_primary").notNull().default(false),
  // Random token the org publishes as TXT _zc8-verify.{hostname} = "zc8-verify={token}".
  verificationToken: text("verification_token"),
  verifiedAt: timestamp("verified_at", { withTimezone: true }),
  lastCheckedAt: timestamp("last_checked_at", { withTimezone: true }),
  lastCheckError: text("last_check_error"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const ORG_REQUEST_STATUSES = ["pending", "approved", "rejected", "cancelled"] as const;
export const ORG_SEGMENTS = ["university", "school", "city", "government", "company", "agro", "other"] as const;

// Not tenant data (there is no org yet), so deliberately no organization_id column: the RLS
// script would otherwise treat it as one. created_org_id is set on approval.
export const orgRequests = projectsSchema.table("org_requests", {
  id: uuid("id").primaryKey().default(sql`uuidv7()`),
  requestedBy: uuid("requested_by")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  slug: text("slug").notNull(),
  segment: text("segment", { enum: ORG_SEGMENTS }).notNull(),
  message: text("message"),
  status: text("status", { enum: ORG_REQUEST_STATUSES }).notNull().default("pending"),
  decidedBy: uuid("decided_by").references(() => user.id, { onDelete: "set null" }),
  decidedAt: timestamp("decided_at", { withTimezone: true }),
  decisionNote: text("decision_note"),
  createdOrgId: uuid("created_org_id").references(() => organization.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  // One open request per slug and per requester.
  uniqueIndex("org_requests_pending_slug").on(table.slug).where(sql`status = 'pending'`),
  uniqueIndex("org_requests_pending_user").on(table.requestedBy).where(sql`status = 'pending'`),
]);

export type Project = typeof projects.$inferSelect;
export type NewProject = typeof projects.$inferInsert;
export type OrgApp = typeof orgApps.$inferSelect;
export type TeamApp = typeof teamApps.$inferSelect;
export type OrgDomain = typeof orgDomains.$inferSelect;
export type OrgRequest = typeof orgRequests.$inferSelect;
