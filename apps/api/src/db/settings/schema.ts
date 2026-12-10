// Settings that used to be environment variables (DECISIONS.md D61). The environment keeps only
// what is needed to reach this table: DATABASE_URL, plus SECRETS_KEY to decrypt what it holds.
//
//   settings.platform  one row per key, the whole install's values (public URL, SMTP, NATS
//                      addresses and credentials, Prometheus, DJI, Stripe, default Maps key).
//                      Edited by platform admins in /admin > Settings.
//   settings.org       one row per (org, key): what each tenant brings for itself (its Google
//                      Maps key, its sign-in policy). Edited by the org's owners/admins in
//                      /{org}/admin; tenant RLS applies.
//
// A secret value lives only in `secret` (AES-256-GCM, src/lib/secrets.ts) and is never returned
// by the API; a plain value lives in `value`. The key catalog is src/settings/catalog.ts.
import { sql } from "drizzle-orm";
import { pgSchema, primaryKey, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { jsonb } from "../jsonb";
import { organization, user } from "../auth/schema";

export const settingsSchema = pgSchema("settings");

export const platformSettings = settingsSchema.table("platform", {
  key: text("key").primaryKey(),
  value: jsonb<unknown>("value"),
  secret: text("secret"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  updatedBy: uuid("updated_by").references(() => user.id, { onDelete: "set null" }),
});

export const orgSettings = settingsSchema.table(
  "org",
  {
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    value: jsonb<unknown>("value"),
    secret: text("secret"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().default(sql`now()`),
    updatedBy: uuid("updated_by").references(() => user.id, { onDelete: "set null" }),
  },
  (t) => [primaryKey({ columns: [t.organizationId, t.key] })],
);
