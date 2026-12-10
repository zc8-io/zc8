import { defineConfig } from "drizzle-kit";

// DATABASE_URL (the registry's own connection, not a new one) — see src/db/committees/schema.ts
// for why this multi-tenant schema reuses the registry database instead of getting its own,
// unlike CIPA's one-database-per-concept model. Still a separate drizzle-kit config (own
// migrations/ output dir, own tracking table) so this schema's migration history stays
// independent and easy to review on its own, the same way CIPA's does despite conceptually
// living in "one Postgres server."
if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL is required — see .env.example (local dev points at docker-compose's postgres service).");
}

export default defineConfig({
  schema: "./src/db/committees/schema.ts",
  out: "./drizzle/committees",
  dialect: "postgresql",
  migrations: {
    table: "__drizzle_migrations_committees",
  },
  dbCredentials: {
    url: process.env.DATABASE_URL,
  },
});
