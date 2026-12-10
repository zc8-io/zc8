// D80: schema "manufacturing" (was "industry"); migrations keep drizzle/industry (history).
// Industry Process app (DECISIONS.md D35; one org app since D43): the org's production lines, each
// usually run by a team, drawn as ordered blocks.
// Every block is a registry asset (public.assets -- a robot, a conveyor, a station, ...) with the
// devices mounted on it; a line is an ordered list of those assets, reordered by drag and drop.
// Assets stay in the registry (one source of truth, edited in the Devices app's Assets table or
// inside this app); this schema only holds the lines and the order.
//
// Editing (lines, steps, the assets themselves) = org owners/admins and the team's leads; members view.
import { sql } from "drizzle-orm";
import { foreignKey, index, integer, pgSchema, text, timestamp, unique, uuid } from "drizzle-orm/pg-core";
import { organization, team } from "../auth/schema";
import { assets } from "../schema";

export const manufacturingSchema = pgSchema("manufacturing");

export const lines = manufacturingSchema.table(
  "lines",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    teamId: uuid("team_id").references(() => team.id, { onDelete: "cascade" }), // the team that runs it; null = the org (D43)
    name: text("name").notNull(),
    description: text("description"),
    // Display order of the lines on the page.
    sort: integer("sort").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("industry_lines_team_idx").on(table.teamId),
    foreignKey({ name: "industry_lines_team_same_org_fk", columns: [table.organizationId, table.teamId], foreignColumns: [team.organizationId, team.id] }),
  ],
);

// One block of a line. An asset appears at most once per line (it may sit on several lines).
export const lineSteps = manufacturingSchema.table(
  "line_steps",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    lineId: uuid("line_id").notNull().references(() => lines.id, { onDelete: "cascade" }),
    assetId: uuid("asset_id").notNull().references(() => assets.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
  },
  (table) => [
    unique("industry_line_steps_asset_key").on(table.lineId, table.assetId),
    index("industry_line_steps_line_idx").on(table.lineId),
    foreignKey({ name: "industry_line_steps_asset_same_org_fk", columns: [table.organizationId, table.assetId], foreignColumns: [assets.organization_id, assets.id] }),
  ],
);

export type Line = typeof lines.$inferSelect;
export type LineStep = typeof lineSteps.$inferSelect;
