import { defineConfig } from "drizzle-kit";

// DATABASE_URL (the registry's own connection) -- same reasoning as drizzle.committees.config.ts:
// multi-tenant data lives in the shared database, but keeps its own migrations/ output dir and
// tracking table so this schema's history stays independently reviewable.
if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL is required — see .env.example (local dev points at docker-compose's postgres service).");
}

export default defineConfig({
  // D80: schema "manufacturing" (was "industry"); the folder and tracking table keep the old name (history).
  schema: "./src/db/manufacturing/schema.ts",
  out: "./drizzle/industry",
  dialect: "postgresql",
  migrations: {
    table: "__drizzle_migrations_industry",
  },
  dbCredentials: {
    url: process.env.DATABASE_URL,
  },
});
