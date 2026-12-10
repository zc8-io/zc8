// CIPA (workplace safety committee) — incident tracking for the "work" and "public" cruzes.
// English schema names throughout (see apps/api/README.md's "CIPA (Postgres)" section for the
// Portuguese->English rename migration); UI text stays Portuguese, only the DB/API layer is
// English. Lives in its own `safety` Postgres schema, in the CIPA database (CIPA_DATABASE_URL)
// rather than the registry database, so the two can be merged later with zero renames (a
// `pg_dump -n safety` from this database restores directly into the registry one).
import { pgSchema, serial, text, integer, timestamp, primaryKey } from "drizzle-orm/pg-core";

export const safety = pgSchema("safety");

// system: "work" | "public" (was sistema: "trabalho" | "publico")
// type: "accident" | "incident", only set for system="public" (was tipo: "acidente" | "incidente")
// severity: "red" | "yellow" — unchanged, already English
export const incidents = safety.table("incidents", {
  id: serial().primaryKey().notNull(),
  system: text().notNull(),
  year: integer().notNull(),
  month: integer().notNull(),
  day: integer().notNull(),
  severity: text().notNull(),
  type: text(),
  category: text(),
  description: text().default("").notNull(),
  notes: text().default("").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).defaultNow().notNull(),
});

// Monthly man-hours / lost days for the "work" system only.
export const workKpis = safety.table(
  "work_kpis",
  {
    year: integer().notNull(),
    month: integer().notNull(),
    manHours: integer("man_hours").default(0).notNull(),
    lostDays: integer("lost_days").default(0).notNull(),
  },
  (table) => [primaryKey({ columns: [table.month, table.year], name: "work_kpis_pkey" })]
);

// User-defined categories for the "public" system's incidents — key/name/color are user data,
// never translated. sortOrder preserves creation order for stable display (was ordem SERIAL).
export const publicCategories = safety.table("public_categories", {
  key: text().primaryKey().notNull(),
  name: text().notNull(),
  color: text().notNull(),
  sortOrder: serial("sort_order").notNull(),
});
