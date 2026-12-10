// Org billing summary for the admin console's Plano tab (apps/docs/src/content/docs/engineering/decisions.md D16).
//   GET /api/orgs/:org/billing   { orgId, providers, current, plans }
// `providers` is empty while every payment provider is dormant (no keys) -- the UI then shows
// "plan changes are done by the zc8 team". Checkout / portal themselves are the provider's own
// endpoints (Stripe: Better Auth's /api/auth/subscription/*, called from apps/web).
import { Elysia, t } from "elysia";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { db } from "../db/client";
import { plans, subscription } from "../db/billing/schema";
import { requireOrgAdmin } from "../access/org-admin";
import { stripeEnabled } from "../billing/providers/stripe";

export const billingRoutes = new Elysia().get(
  "/api/orgs/:org/billing",
  async ({ request, set, params }) => {
    const ctx = await requireOrgAdmin(request, set, params.org);
    if ("error" in ctx) return ctx;
    const [current] = await db
      .select({
        plan: subscription.plan,
        status: subscription.status,
        provider: subscription.provider,
        periodEnd: subscription.periodEnd,
        cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
      })
      .from(subscription)
      .where(and(eq(subscription.referenceId, ctx.org.id), inArray(subscription.status, ["active", "trialing", "past_due"])))
      .orderBy(desc(subscription.createdAt))
      .limit(1);
    const providers = stripeEnabled() ? ["stripe"] : [];
    const rows = await db.select().from(plans).where(eq(plans.isActive, true)).orderBy(asc(plans.priceMonthlyCents));
    return {
      orgId: ctx.org.id,
      providers,
      current: current ?? null,
      plans: rows.map((p) => ({
        code: p.code,
        name: p.name,
        priceMonthlyCents: p.priceMonthlyCents,
        selfService: p.selfService,
        // Buyable right now through a provider (Stripe: needs a price id).
        purchasable: providers.includes("stripe") && p.selfService && Boolean(p.stripePriceId),
        limits: { teams: p.maxTeams, members: p.maxMembers, devices: p.maxDevices, players: p.maxPlayers, domains: p.maxDomains },
      })),
    };
  },
  { params: t.Object({ org: t.String() }), detail: { summary: "Org plan, subscription and buyable plans", tags: ["billing"] } },
);
