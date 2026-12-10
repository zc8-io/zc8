// Alerts app (apps/docs/src/content/docs/engineering/decisions.md D21). A rule watches one sensor stream of one device and
// fires when its condition holds:
//   mode "live"  -- evaluated on every new reading the parser writes to NATS KV LAST (src/alerts/live.ts)
//   mode "query" -- evaluated every `check_every_minutes` against a window of stored history
//                   (src/alerts/scheduled.ts): an aggregate (avg/min/max/...) compared with a fixed
//                   threshold, or its % change versus the previous window.
//   mode "agent_offline" -- a player's agent (or any of the org's players: player_id null) has been
//                   offline longer than `window_minutes` (fleet presence, D50); value = how many.
//   mode "site"  -- managed sites (D84; site_id null = every site of the org) with a problem `site_check`:
//                   offline / backlog (data waiting longer than window_minutes) / disk (>= threshold %) /
//                   update_failed (in the last window_minutes) / drift (behind the latest release); value = how many.
// A rule is a small state machine (ok <-> firing). Each ok->firing transition opens an event (the
// alert history the UI reports on) and notifies: email to `notify_emails`, and an in-platform
// notification per recipient user (alerts.notifications, shown by the header bell). firing->ok
// closes the event. `cooldown_minutes` keeps a flapping signal from re-notifying.
import { sql } from "drizzle-orm";
import { boolean, doublePrecision, index, integer, pgSchema, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { jsonb } from "../jsonb";
import { organization, team, user } from "../auth/schema";
import { deviceGroups, devices, sensors } from "../schema";
import { players } from "../kiosk/schema";
import { sites } from "../sites/schema";

export const alertsSchema = pgSchema("alerts");

export const ALERT_MODES = ["live", "query", "agent_offline", "site"] as const;
export const SITE_CHECKS = ["offline", "backlog", "disk", "update_failed", "drift"] as const;
export type SiteCheck = (typeof SITE_CHECKS)[number];
export const ALERT_OPERATORS = [">", ">=", "<", "<=", "==", "!="] as const;
export const ALERT_AGGREGATES = ["last", "avg", "min", "max", "sum", "delta", "count"] as const;
export const ALERT_COMPARE = ["threshold", "previous_window"] as const;
export const ALERT_SEVERITIES = ["info", "warning", "critical"] as const;
export type AlertMode = (typeof ALERT_MODES)[number];
export type AlertOperator = (typeof ALERT_OPERATORS)[number];
export type AlertAggregate = (typeof ALERT_AGGREGATES)[number];
export type AlertCompare = (typeof ALERT_COMPARE)[number];
export type AlertSeverity = (typeof ALERT_SEVERITIES)[number];

export type AlertAction = { kind: "command"; deviceId: string; command: string; params?: Record<string, unknown> };

export const alertRules = alertsSchema.table(
  "rules",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    // Owning team (its members are notified in-app); null = org-level.
    teamId: uuid("team_id").references(() => team.id, { onDelete: "set null" }),
    name: text("name").notNull(),
    mode: text("mode").$type<AlertMode>().notNull(),
    enabled: boolean("enabled").notNull().default(true),
    severity: text("severity").$type<AlertSeverity>().notNull().default("warning"),
    // Target: a device's sensor_type stream, optionally narrowed to one sensor (devices may carry
    // several sensors of the same type).
    // (null for agent_offline rules, which watch players instead.)
    deviceId: uuid("device_id").references(() => devices.id, { onDelete: "cascade" }),
    sensorId: uuid("sensor_id").references(() => sensors.id, { onDelete: "cascade" }),
    // D58: or a group -- the rule fires when any member meets the condition (device_id/sensor_id null).
    groupId: uuid("group_id").references(() => deviceGroups.id, { onDelete: "set null" }),
    sensorType: text("sensor_type").notNull().default(""),
    // agent_offline: the player watched; null = every player of the org.
    playerId: uuid("player_id").references(() => players.id, { onDelete: "cascade" }),
    // site: the site watched (null = every site of the org) and what to watch (D84).
    siteId: uuid("site_id").references(() => sites.id, { onDelete: "cascade" }),
    siteCheck: text("site_check").$type<SiteCheck>(),
    // Condition. Live rules always use the latest reading ("last").
    aggregate: text("aggregate").$type<AlertAggregate>().notNull().default("last"),
    windowMinutes: integer("window_minutes").notNull().default(60),
    compareTo: text("compare_to").$type<AlertCompare>().notNull().default("threshold"),
    operator: text("operator").$type<AlertOperator>().notNull(),
    threshold: doublePrecision("threshold").notNull(),
    checkEveryMinutes: integer("check_every_minutes").notNull().default(15),
    cooldownMinutes: integer("cooldown_minutes").notNull().default(30),
    // Delivery.
    notifyEmails: jsonb("notify_emails").$type<string[]>().notNull().default([]),
    notifyInApp: boolean("notify_in_app").notNull().default(true),
    // Optional action when the rule fires (DECISIONS.md D33): send a device command through the
    // command engine (src/lns/engine.ts), e.g. "tank < 20% -> open the fill valve".
    action: jsonb("action").$type<AlertAction | null>(),
    locale: text("locale").notNull().default("en"),
    // Engine state.
    state: text("state").$type<"ok" | "firing">().notNull().default("ok"),
    lastValue: doublePrecision("last_value"),
    lastEvaluatedAt: timestamp("last_evaluated_at", { withTimezone: true }),
    lastFiredAt: timestamp("last_fired_at", { withTimezone: true }),
    lastError: text("last_error"),
    createdBy: uuid("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("alert_rules_org_idx").on(table.organizationId), index("alert_rules_device_idx").on(table.deviceId)],
);

// One firing episode of a rule: opened on ok->firing, closed (resolved_at) on firing->ok.
export const alertEvents = alertsSchema.table(
  "events",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    ruleId: uuid("rule_id").notNull().references(() => alertRules.id, { onDelete: "cascade" }),
    severity: text("severity").$type<AlertSeverity>().notNull(),
    value: doublePrecision("value"),
    message: text("message").notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    emailedTo: jsonb("emailed_to").$type<string[]>().notNull().default([]),
  },
  (table) => [index("alert_events_org_started_idx").on(table.organizationId, table.startedAt), index("alert_events_rule_idx").on(table.ruleId)],
);

// In-platform notifications (header bell). Per user; generic enough for other sources later.
export const notifications = alertsSchema.table(
  "notifications",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    userId: uuid("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
    eventId: uuid("event_id").references(() => alertEvents.id, { onDelete: "cascade" }),
    severity: text("severity").$type<AlertSeverity>().notNull().default("info"),
    title: text("title").notNull(),
    body: text("body").notNull().default(""),
    // App path to open, e.g. /imt/alerts?tab=history.
    link: text("link"),
    readAt: timestamp("read_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("notifications_user_idx").on(table.userId, table.createdAt)],
);
