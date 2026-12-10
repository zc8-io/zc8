// Reports app (apps/docs/src/content/docs/engineering/decisions.md D22): PDF reports rendered server-side from a template
// (src/reports/templates) over a selection of assets/devices/sensors and a period -- downloaded,
// emailed on demand, or saved and emailed on a schedule (src/reports/scheduler.ts).
import { sql } from "drizzle-orm";
import { boolean, date, index, pgSchema, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { jsonb } from "../jsonb";
import { organization, team, user } from "../auth/schema";

export const reportsSchema = pgSchema("reports");

export const REPORT_TEMPLATES = ["energy", "water", "data", "alerts", "ev"] as const;
export const REPORT_PERIODS = ["last_7_days", "last_30_days", "this_month", "last_month", "custom"] as const;
export const REPORT_SCHEDULES = ["none", "weekly", "monthly"] as const;
export type ReportTemplate = (typeof REPORT_TEMPLATES)[number];
export type ReportPeriod = (typeof REPORT_PERIODS)[number];
export type ReportSchedule = (typeof REPORT_SCHEDULES)[number];

// groups (D58): device/asset/sensor groups, expanded into their members when the report renders.
export type ReportSelection = { assets?: string[]; devices?: string[]; sensors?: string[]; groups?: string[] };
// Template parameters: tariff per unit (kWh / m³), currency, liters per pulse (water meters),
// sensor types to include (data template), whether to append the raw readings.
export type ReportParams = {
  title?: string;
  tariff?: number;
  currency?: string;
  litersPerPulse?: number;
  sensorTypes?: string[];
  includeReadings?: boolean;
};

export const savedReports = reportsSchema.table(
  "saved_reports",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    teamId: uuid("team_id").references(() => team.id, { onDelete: "set null" }),
    name: text("name").notNull(),
    template: text("template").$type<ReportTemplate>().notNull(),
    selection: jsonb("selection").$type<ReportSelection>().notNull().default({}),
    params: jsonb("params").$type<ReportParams>().notNull().default({}),
    period: text("period").$type<ReportPeriod>().notNull().default("last_month"),
    periodStart: date("period_start"),
    periodEnd: date("period_end"),
    schedule: text("schedule").$type<ReportSchedule>().notNull().default("none"),
    recipients: jsonb("recipients").$type<string[]>().notNull().default([]),
    locale: text("locale").notNull().default("en"),
    enabled: boolean("enabled").notNull().default(true),
    lastSentAt: timestamp("last_sent_at", { withTimezone: true }),
    createdBy: uuid("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("saved_reports_org_idx").on(table.organizationId)],
);

// Every email delivery (on demand or scheduled), for the UI's history and debugging.
export const reportDeliveries = reportsSchema.table(
  "deliveries",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    reportId: uuid("report_id").references(() => savedReports.id, { onDelete: "cascade" }),
    template: text("template").$type<ReportTemplate>().notNull(),
    recipients: jsonb("recipients").$type<string[]>().notNull().default([]),
    ok: boolean("ok").notNull(),
    error: text("error"),
    sentAt: timestamp("sent_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("report_deliveries_org_idx").on(table.organizationId, table.sentAt)],
);
