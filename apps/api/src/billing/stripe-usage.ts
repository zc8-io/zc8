// D91: pay as you go through Stripe. Every hour (leader job) the usage beyond each plan's allowance is sent to Stripe
// Billing Meters for orgs that pay through Stripe: the event names come from the platform setting billing.stripeMeters
// ({"lake.scan_bytes": "<meter event name>", ...}); bytes go in MB, video in minutes; only the part not sent yet
// (billing.usage.reported) is sent, with an idempotent identifier, so a retry never bills twice. Dormant until Stripe
// is on (src/billing/providers/stripe.ts) and the meters are named. In Stripe: one meter per metric (sum), a metered
// price on it (per MB = the per-GB price / 1000), added to the plan's subscription.
import Stripe from "stripe";
import { and, eq, inArray, isNotNull } from "drizzle-orm";
import { ownerDb } from "../db/client";
import { plans, subscription, usage } from "../db/billing/schema";
import { organization } from "../db/auth/schema";
import { registerJob } from "../jobs/leader";
import { setting } from "../settings/store";
import { stripeEnabled } from "./providers/stripe";
import { CHARGED_METRICS, monthOf } from "./usage";

const unitSize = (metric: string) => (metric.endsWith("_bytes") ? 1e6 : 1); // MB | minute

// Units beyond the allowance this month (pure; test/usage.test.ts).
export function billableUnits(metric: string, quantity: number, allowance: number | undefined): number {
  if (allowance === undefined) return 0;
  return Math.floor(Math.max(0, quantity - allowance) / unitSize(metric));
}

async function run() {
  if (!stripeEnabled()) return;
  let meters: Record<string, string> = {};
  try {
    meters = JSON.parse(setting("billing.stripeMeters") ?? "{}");
  } catch {
    console.warn("[usage-stripe] billing.stripeMeters isn't valid JSON");
    return;
  }
  if (!Object.keys(meters).length) return;
  const stripe = new Stripe(setting("billing.stripeSecretKey")!);
  const month = monthOf();
  const subs = await ownerDb
    .select({ orgId: subscription.referenceId, customer: organization.stripeCustomerId, allowance: plans.usageAllowance, prices: plans.usagePrices })
    .from(subscription)
    .innerJoin(plans, eq(plans.code, subscription.plan))
    .innerJoin(organization, eq(organization.id, subscription.referenceId))
    .where(and(eq(subscription.provider, "stripe"), inArray(subscription.status, ["active", "trialing", "past_due"]), isNotNull(organization.stripeCustomerId)));
  for (const s of subs) {
    const rows = await ownerDb.select().from(usage).where(and(eq(usage.organizationId, s.orgId), eq(usage.month, month), inArray(usage.metric, [...CHARGED_METRICS])));
    for (const r of rows) {
      const event = meters[r.metric];
      if (!event || !s.prices?.[r.metric]) continue;
      const billable = billableUnits(r.metric, Number(r.quantity), s.allowance?.[r.metric]);
      const delta = billable - Number(r.reported);
      if (delta <= 0) continue;
      try {
        await stripe.billing.meterEvents.create({
          event_name: event,
          payload: { stripe_customer_id: s.customer!, value: String(delta) },
          identifier: `zc8-${s.orgId}-${month}-${r.metric}-${billable}`,
        });
        await ownerDb.update(usage).set({ reported: billable }).where(and(eq(usage.organizationId, s.orgId), eq(usage.month, month), eq(usage.metric, r.metric)));
      } catch (e) {
        console.error(`[usage-stripe] ${s.orgId} ${r.metric}: ${(e as Error).message}`);
      }
    }
  }
}

registerJob({ name: "usage-stripe", everyMs: 60 * 60_000, run });
