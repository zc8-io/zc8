import { defineConfig } from "drizzle-kit";

// Project management mirror (OpenProject, D63) -- its own migrations dir and tracking table, like lns.
if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL is required — see .env.example (local dev points at docker-compose's postgres service).");
}

export default defineConfig({
  schema: "./src/db/pm/schema.ts",
  out: "./drizzle/pm",
  dialect: "postgresql",
  migrations: {
    table: "__drizzle_migrations_pm",
  },
  dbCredentials: {
    url: process.env.DATABASE_URL,
  },
});
