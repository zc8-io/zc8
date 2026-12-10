// Public-facing marketing/info pages for an org or a team within it (docs: "zc8.example.com/{org}
// and zc8.example.com/{org}/{team} each get a single public page, editable without redeploying").
// This is a content row, not code -- apps/web renders whatever's here generically, so a new
// org/team's public page is "insert a row," never a new route file or a rebuild/redeploy.
//
// teamId null = the org-level page (zc8.example.com/{org}); set = that team's page
// (zc8.example.com/{org}/{team}). unique(organizationId, teamId) means at most one page per
// org-level or per-team slot -- teamId itself can't be globally unique (two different orgs'
// teams would collide), so the pair is the real key.
import { customType, foreignKey, pgSchema, text, timestamp, unique, uuid } from "drizzle-orm/pg-core";
import { jsonb } from "../jsonb";
import { sql } from "drizzle-orm";
import { organization, team } from "../auth/schema";

export const content = pgSchema("content");

export const publicPages = content.table(
  "public_pages",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    teamId: uuid("team_id").references(() => team.id, { onDelete: "cascade" }),
    tagline: text("tagline").notNull(),
    // Markdown, rendered as-is -- no block editor yet, just enough to not be plain unstyled
    // text. A future CMS-style editor would still write to this same column.
    body: text("body").notNull(),
    heroImageUrl: text("hero_image_url"),
    // The org's/team's own website (its independent site): the landing page links out to it.
    websiteUrl: text("website_url"),
    // More outbound links shown on the landing page (social, docs, a lab page...), in order.
    links: jsonb("links").$type<{ label: string; url: string }[]>().notNull().default([]),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique("public_pages_org_team_key").on(table.organizationId, table.teamId),
    foreignKey({
      name: "public_pages_team_same_org_fk",
      columns: [table.organizationId, table.teamId],
      foreignColumns: [team.organizationId, team.id],
    }),
  ],
);

export type PublicPage = typeof publicPages.$inferSelect;
export type NewPublicPage = typeof publicPages.$inferInsert;

// Raw bytes (Bun's SQL client binds and returns Buffers for bytea as-is).
export const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => "bytea" });

// White-label branding (plan feature `white_label`, enterprise): the org's own name and logo shown
// instead of zc8's in the header and sidebar on its pages. The row may exist while the plan doesn't
// allow it -- it's then simply not served (src/routes/branding.ts).
export const branding = content.table("branding", {
  organizationId: uuid("organization_id")
    .primaryKey()
    .references(() => organization.id, { onDelete: "cascade" }),
  name: text("name"),
  logo: bytea("logo"),
  logoMime: text("logo_mime"),
  logoSha: text("logo_sha"), // sha256 hex of logo: the ETag and the cache-busting query
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export type Branding = typeof branding.$inferSelect;
