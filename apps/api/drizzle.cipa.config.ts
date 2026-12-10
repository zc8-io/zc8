import { defineConfig } from "drizzle-kit";

// CIPA_DATABASE_URL points at a dedicated database inside the same Postgres server as
// DATABASE_URL (the registry) — two databases, one server, see apps/api/README.md's "Registry
// (Postgres)" section for the planned future merge. No fallback default, same reasoning as
// drizzle.config.ts's DATABASE_URL check: a silently-defaulted connection string is exactly the
// kind of guess that should fail loudly instead.
if (!process.env.CIPA_DATABASE_URL) {
  throw new Error("CIPA_DATABASE_URL is required — see .env.example.");
}

export default defineConfig({
  schema: "./src/db/cipa/schema.ts",
  out: "./drizzle/cipa",
  dialect: "postgresql",
  migrations: {
    table: "__drizzle_migrations_cipa",
  },
  dbCredentials: {
    url: process.env.CIPA_DATABASE_URL,
  },
});
