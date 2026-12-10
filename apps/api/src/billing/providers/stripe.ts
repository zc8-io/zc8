// Stripe through @better-auth/stripe (apps/docs/src/content/docs/engineering/decisions.md D16) -- DORMANT until both
// STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET are set; until then this returns null, no plugin
// loads, no route exists, and plans stay manual (platform console / org-request approval).
//
// Turning it on (test mode first):
//   1. Stripe dashboard: one Product per self-service plan, a monthly (and optional annual) Price;
//      put the price ids on billing.plans (stripe_price_id / stripe_annual_price_id) and set
//      self_service = true on the plans customers may buy.
//   2. Webhook endpoint {APP_URL}/api/auth/stripe/webhook with the subscription + checkout events;
//      its signing secret -> STRIPE_WEBHOOK_SECRET. Secret key -> STRIPE_SECRET_KEY.
//   3. Restart the API. Org owners/admins then see "Assinar" / "Gerenciar cobrança" on the
//      admin console's Plano tab (GET /api/orgs/:org/billing says what's enabled).
// Brazil: Stripe BR accepts cards, boleto and Pix on Checkout (enable them as payment methods in
// the dashboard). A Brazilian gateway (Asaas, Pagar.me, Iugu -- NF-e, boleto/Pix-first) would be a
// sibling module here writing billing.subscription with provider = "<name>" and its own ids.
//
// The customer is the organization (organization.stripe_customer_id), never the user: B2B, the
// org pays (billing schema header). Only the org's owners/admins may buy or manage its plan.
import Stripe from "stripe";
import { stripe } from "@better-auth/stripe";
import { and, eq, isNotNull } from "drizzle-orm";
import { ownerDb as db } from "../../db/client";
import { member } from "../../db/auth/schema";
import { plans, subscription } from "../../db/billing/schema";
import { syncPlanApps } from "../limits";
import { setting } from "../../settings/store";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const stripeEnabled = () => Boolean(setting("billing.stripeSecretKey") && setting("billing.stripeWebhookSecret"));

// After any Stripe-driven change: tag the row's provider and re-derive the org's installed apps
// from whatever plan is now in force (getOrgLimits picks the latest active/trialing row).
async function afterChange(sub: { id: string; referenceId: string }) {
  await db.update(subscription).set({ provider: "stripe", updatedAt: new Date() }).where(eq(subscription.id, sub.id));
  await syncPlanApps(sub.referenceId);
}

export function stripeBillingPlugin() {
  if (!stripeEnabled()) return null;
  return stripe({
    stripeClient: new Stripe(setting("billing.stripeSecretKey")!),
    stripeWebhookSecret: setting("billing.stripeWebhookSecret")!,
    createCustomerOnSignUp: false, // users aren't customers; orgs are
    organization: { enabled: true },
    subscription: {
      enabled: true,
      requireEmailVerification: true,
      // Buyable plans come from the database, not code: self-service rows with a Stripe price.
      plans: async () =>
        (await db.select().from(plans).where(and(eq(plans.selfService, true), eq(plans.isActive, true), isNotNull(plans.stripePriceId)))).map((p) => ({
          name: p.code,
          priceId: p.stripePriceId!,
          ...(p.stripeAnnualPriceId ? { annualDiscountPriceId: p.stripeAnnualPriceId } : {}),
        })),
      // referenceId is an organization id; only its owners/admins may act on its billing.
      authorizeReference: async ({ user, referenceId }) => {
        if (!UUID.test(referenceId)) return false;
        const [m] = await db
          .select({ role: member.role })
          .from(member)
          .where(and(eq(member.organizationId, referenceId), eq(member.userId, user.id)));
        return m?.role === "owner" || m?.role === "admin";
      },
      onSubscriptionComplete: async ({ subscription: sub }) => afterChange(sub),
      onSubscriptionUpdate: async ({ subscription: sub }) => afterChange(sub),
      onSubscriptionCancel: async ({ subscription: sub }) => afterChange(sub),
      onSubscriptionDeleted: async ({ subscription: sub }) => afterChange(sub),
    },
  });
}
