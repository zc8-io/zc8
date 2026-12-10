import { defineConfig } from "drizzle-kit";

if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL is required — see .env.example (local dev points at docker-compose's postgres service).");
}

export default defineConfig({
  schema: "./src/db/content/schema.ts",
  out: "./drizzle/content",
  dialect: "postgresql",
  migrations: {
    table: "__drizzle_migrations_content",
  },
  dbCredentials: {
    url: process.env.DATABASE_URL,
  },
});
