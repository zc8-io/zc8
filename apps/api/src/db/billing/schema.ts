// Plans and subscriptions -- the organization is the paying customer (B2B: a university, city or
// company signs, not an individual), so the subscription hangs off auth.organization.
//
// Why not zc8's per-user plan (users.plan + user_plans_config): it conflated two things. "How many
// orgs may this person create" is platform policy, enforced by Better Auth's own
// organization({ allowUserToCreateOrganization, organizationLimit }) hooks (src/lib/auth.ts).
// "How many teams/members/devices does this tenant get" is the contract, and belongs to the org.
// zc8's limit columns (max_teams_per_org, max_members_per_org, max_devices_per_team,
// max_apps_per_team) map 1:1 onto `plans` below.
//
// `subscription` is deliberately the exact shape of Better Auth's Stripe plugin table
// (@better-auth/stripe: plan, referenceId, stripeCustomerId, stripeSubscriptionId, status,
// periodStart/End, trialStart/End, cancelAtPeriodEnd, seats) with referenceId = organization id --
// turning on paid self-service later is enabling that plugin, not a migration. Until then rows are
// written by hand/seed (status "active", no Stripe ids).
//
// Payment providers (DECISIONS.md D16; src/billing/providers): `provider` says who owns a row --
// "manual" (platform admin / org-request approval), "stripe" (the Better Auth plugin, dormant until
// STRIPE_* keys are set), or a Brazilian gateway later (boleto/Pix/NF-e), which stores its ids in
// provider_customer_id / provider_subscription_id. The latest active/trialing row wins
// (src/billing/limits.ts getOrgLimits), so a canceled paid subscription falls back to the manual
// free row underneath it.
//
// Limits are read by src/billing/limits.ts and enforced at the Better Auth hooks (maximumTeams,
// membershipLimit) and on device/device-group creation. -1 = unlimited.
import { sql } from "drizzle-orm";
import { bigint, boolean, date, index, integer, pgSchema, primaryKey, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { jsonb } from "../jsonb";
import { organization } from "../auth/schema";

export const billing = pgSchema("billing");

export const plans = billing.table("plans", {
  id: uuid("id").primaryKey().default(sql`uuidv7()`),
  // Stable machine name, what subscription.plan stores (Stripe plugin convention: plan *name*).
  code: text("code").notNull().unique(), // free | pro | enterprise | ...
  name: text("name").notNull(),
  maxTeams: integer("max_teams").notNull().default(-1),
  maxMembers: integer("max_members").notNull().default(-1),
  maxDevices: integer("max_devices").notNull().default(-1),
  maxDeviceGroups: integer("max_device_groups").notNull().default(-1),
  maxPlayers: integer("max_players").notNull().default(-1),
  // White-label hostnames (projects.org_domains, DECISIONS.md D17).
  maxDomains: integer("max_domains").notNull().default(-1),
  // White-label branding: the org's own name and logo instead of zc8's (content.branding).
  whiteLabel: boolean("white_label").notNull().default(false),
  // Org admins manage their own sites (Administration › Sites, D84).
  sites: boolean("sites").notNull().default(false),
  // Display price (BRL cents per month); what a provider actually charges is its own price object.
  priceMonthlyCents: integer("price_monthly_cents"),
  // Stripe Price ids (dashboard); a plan without one can't be bought through Stripe.
  stripePriceId: text("stripe_price_id"),
  stripeAnnualPriceId: text("stripe_annual_price_id"),
  // Sold through self-service checkout (false: enterprise / contract plans, set by an operator).
  selfService: boolean("self_service").notNull().default(false),
  // App slugs this plan may install (projects.org_apps); null = every app in the catalog.
  includedApps: jsonb("included_apps").$type<string[] | null>(),
  // D91: what the plan includes per month per usage metric (missing = unlimited) and the price beyond it
  // (BRL cents per GB / per minute); src/billing/usage.ts.
  usageAllowance: jsonb("usage_allowance").$type<Record<string, number> | null>(),
  usagePrices: jsonb("usage_prices").$type<Record<string, number> | null>(),
  isActive: boolean("is_active").notNull().default(true),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const subscription = billing.table(
  "subscription",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    plan: text("plan")
      .notNull()
      .references(() => plans.code, { onUpdate: "cascade" }),
    referenceId: uuid("reference_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    stripeCustomerId: text("stripe_customer_id"),
    stripeSubscriptionId: text("stripe_subscription_id"),
    // active | trialing | past_due | canceled | incomplete (Stripe's own vocabulary)
    status: text("status").notNull().default("active"),
    periodStart: timestamp("period_start", { withTimezone: true }),
    periodEnd: timestamp("period_end", { withTimezone: true }),
    trialStart: timestamp("trial_start", { withTimezone: true }),
    trialEnd: timestamp("trial_end", { withTimezone: true }),
    cancelAtPeriodEnd: boolean("cancel_at_period_end").default(false),
    cancelAt: timestamp("cancel_at", { withTimezone: true }),
    canceledAt: timestamp("canceled_at", { withTimezone: true }),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    seats: integer("seats"),
    billingInterval: text("billing_interval"),
    stripeScheduleId: text("stripe_schedule_id"),
    provider: text("provider").notNull().default("manual"),
    providerCustomerId: text("provider_customer_id"),
    providerSubscriptionId: text("provider_subscription_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("subscription_reference_idx").on(table.referenceId)],
);

// D91: usage per org, month and metric (src/billing/usage.ts).
export const usage = billing.table(
  "usage",
  {
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    month: date("month").notNull(),
    metric: text("metric").notNull(),
    quantity: bigint("quantity", { mode: "number" }).notNull().default(0),
    alertedPct: integer("alerted_pct").notNull().default(0),
    // units beyond the allowance already sent to Stripe (MB / minutes), src/billing/stripe-usage.ts
    reported: bigint("reported", { mode: "number" }).notNull().default(0),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.organizationId, t.month, t.metric] })],
);

export type Plan = typeof plans.$inferSelect;
export type Subscription = typeof subscription.$inferSelect;
