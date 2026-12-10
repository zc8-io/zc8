import { defineConfig } from "drizzle-kit";

// DATABASE_URL (the registry's own connection) -- same reasoning as drizzle.committees.config.ts:
// multi-tenant data lives in the shared database, but keeps its own migrations/ output dir and
// tracking table so this schema's history stays independently reviewable.
if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL is required — see .env.example (local dev points at docker-compose's postgres service).");
}

export default defineConfig({
  // D81: schema "inventory" (was "warehouse"); the folder and tracking table keep the old name (history).
  schema: "./src/db/inventory/schema.ts",
  out: "./drizzle/warehouse",
  dialect: "postgresql",
  migrations: {
    table: "__drizzle_migrations_warehouse",
  },
  dbCredentials: {
    url: process.env.DATABASE_URL,
  },
});
