import { defineConfig } from "drizzle-kit";

// DATABASE_URL (the registry's own connection) -- same reasoning as drizzle.committees.config.ts:
// multi-tenant data lives in the shared database, but keeps its own migrations/ output dir and
// tracking table so this schema's history stays independently reviewable.
if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL is required — see .env.example (local dev points at docker-compose's postgres service).");
}

export default defineConfig({
  schema: "./src/db/facilities/schema.ts",
  out: "./drizzle/facilities",
  dialect: "postgresql",
  migrations: {
    table: "__drizzle_migrations_facilities",
  },
  dbCredentials: {
    url: process.env.DATABASE_URL,
  },
});
