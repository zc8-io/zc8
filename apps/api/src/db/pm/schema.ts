// Project management mirror (DECISIONS.md D63): an org's OpenProject instance, mirrored -- never a
// second task system. OpenProject is where work is planned, assigned and closed; zc8 keeps a copy
// of its projects and work packages (refreshed by src/pm/sync.ts) only to show, next to a device,
// asset, sensor, space or warehouse item, the work that concerns it. Tasks zc8 opens are created IN
// OpenProject (src/pm/openproject.ts) and come back through the mirror like any other.
//
// The link between a work package and a zc8 thing lives in OpenProject itself, as a token in its
// description (or a configured custom field): "zc8:device:{uuid}" (also asset / sensor / space /
// item). So it survives a re-sync, OpenProject users see it, and zc8 stores no task data of its own.
import { sql } from "drizzle-orm";
import { boolean, date, index, integer, pgSchema, text, timestamp, unique, uuid } from "drizzle-orm/pg-core";
import { organization } from "../auth/schema";
import { jsonb } from "../jsonb";

export const pmSchema = pgSchema("pm");

export const PM_PROVIDERS = ["openproject"] as const;
export const LINK_KINDS = ["device", "asset", "sensor", "space", "item"] as const;
export type LinkKind = (typeof LINK_KINDS)[number];

export const pmConnections = pmSchema.table("connections", {
  id: uuid("id").primaryKey().default(sql`uuidv7()`),
  organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
  provider: text("provider").$type<(typeof PM_PROVIDERS)[number]>().notNull().default("openproject"),
  name: text("name").notNull(),
  // e.g. https://openproject.example.com (API v3 under /api/v3).
  baseUrl: text("base_url").notNull(),
  // An OpenProject API token (My account > Access tokens), encrypted with SECRETS_KEY
  // (src/lib/secrets.ts); never returned by the API. Its user's rights are what zc8 can see/do.
  apiTokenEnc: text("api_token_enc").notNull(),
  // Optional: only these OpenProject projects (identifiers); empty = every project the token sees.
  projects: jsonb("projects").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
  // Optional: a work-package custom field holding zc8 links (e.g. "customField7"), read besides the description.
  linkField: text("link_field"),
  enabled: boolean("enabled").notNull().default(true),
  // The newest work-package updatedAt seen: the next sync asks only for what changed since.
  cursor: text("cursor"),
  lastSyncAt: timestamp("last_sync_at", { withTimezone: true }),
  lastError: text("last_error"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const pmProjects = pmSchema.table(
  "projects",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    connectionId: uuid("connection_id").notNull().references(() => pmConnections.id, { onDelete: "cascade" }),
    externalId: integer("external_id").notNull(),
    identifier: text("identifier").notNull(),
    name: text("name").notNull(),
    active: boolean("active").notNull().default(true),
    syncedAt: timestamp("synced_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique("pm_projects_conn_ext").on(t.connectionId, t.externalId)],
);

export const pmTasks = pmSchema.table(
  "tasks",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    connectionId: uuid("connection_id").notNull().references(() => pmConnections.id, { onDelete: "cascade" }),
    externalId: integer("external_id").notNull(),
    projectExternalId: integer("project_external_id"),
    projectName: text("project_name"),
    subject: text("subject").notNull(),
    type: text("type"),
    status: text("status"),
    isClosed: boolean("is_closed").notNull().default(false),
    priority: text("priority"),
    assignee: text("assignee"),
    author: text("author"),
    startDate: date("start_date"),
    dueDate: date("due_date"),
    percentDone: integer("percent_done"),
    // First ~600 characters of the description (plain), for the list; the full text stays in OpenProject.
    excerpt: text("excerpt"),
    links: jsonb("links").$type<{ kind: LinkKind; id: string }[]>().notNull().default(sql`'[]'::jsonb`),
    updatedAtExt: timestamp("updated_at_ext", { withTimezone: true }),
    createdAtExt: timestamp("created_at_ext", { withTimezone: true }),
    syncedAt: timestamp("synced_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique("pm_tasks_conn_ext").on(t.connectionId, t.externalId), index("pm_tasks_org_idx").on(t.organizationId, t.isClosed)],
);

// One row per (task, linked thing), for "tasks of this device" without scanning jsonb.
export const pmTaskLinks = pmSchema.table(
  "task_links",
  {
    taskId: uuid("task_id").notNull().references(() => pmTasks.id, { onDelete: "cascade" }),
    organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    kind: text("kind").$type<LinkKind>().notNull(),
    entityId: uuid("entity_id").notNull(),
  },
  (t) => [unique("pm_task_links_key").on(t.taskId, t.kind, t.entityId), index("pm_task_links_entity_idx").on(t.organizationId, t.kind, t.entityId)],
);
