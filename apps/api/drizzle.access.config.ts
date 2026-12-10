import { defineConfig } from "drizzle-kit";

// DATABASE_URL (the registry's own connection) -- resource_grants has real FKs into assets/
// sensors, so it has to live in the same database as the registry, not a separate one.
if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL is required — see .env.example (local dev points at docker-compose's postgres service).");
}

export default defineConfig({
  schema: "./src/db/access/schema.ts",
  out: "./drizzle/access",
  dialect: "postgresql",
  migrations: {
    table: "__drizzle_migrations_access",
  },
  dbCredentials: {
    url: process.env.DATABASE_URL,
  },
});
