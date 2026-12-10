// D91: pay as you go. What an org uses is counted per calendar month (UTC) in billing.usage. Three metrics are
// charged -- lake.scan_bytes (SQL), lake.download_bytes (Parquet/CSV/Arrow downloads), video.minutes -- the rest
// only counted. A plan includes an amount per month (plans.usage_allowance; a missing metric = unlimited); past
// it a request is refused (hard cap) unless the plan prices the metric (plans.usage_prices) and the org allowed
// spending beyond its allowance (org setting usage.overageBudgetCents). Org owners/admins are emailed at 80 % and
// 100 % of an allowance, once each per month. Bookkeeping across orgs: ownerDb with explicit org ids.
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { ownerDb } from "../db/client";
import { plans, subscription, usage } from "../db/billing/schema";
import { member, organization, user } from "../db/auth/schema";
import { orgSetting } from "../settings/store";
import { sendMail } from "../lib/mail";

export const CHARGED_METRICS = ["lake.scan_bytes", "lake.download_bytes", "video.minutes"] as const;
export const COUNTED_METRICS = ["api.requests", "live.messages", "connector.calls"] as const;
export type UsageMetric = (typeof CHARGED_METRICS)[number] | (typeof COUNTED_METRICS)[number];

// Prices are per GB for byte metrics, per unit otherwise.
const GB = 1e9;
export const unitOf = (m: string) => (m.endsWith("_bytes") ? GB : 1);

export const monthOf = (d = new Date()) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-01`;

export type PlanUsage = { code: string; allowance: Record<string, number>; prices: Record<string, number> };

export async function planUsage(orgId: string): Promise<PlanUsage> {
  const [row] = await ownerDb
    .select({ code: plans.code, allowance: plans.usageAllowance, prices: plans.usagePrices })
    .from(subscription)
    .innerJoin(plans, eq(plans.code, subscription.plan))
    .where(and(eq(subscription.referenceId, orgId), inArray(subscription.status, ["active", "trialing"])))
    .orderBy(desc(subscription.createdAt))
    .limit(1);
  const r = row ?? (await ownerDb.select({ code: plans.code, allowance: plans.usageAllowance, prices: plans.usagePrices }).from(plans).where(eq(plans.code, "free")))[0];
  return { code: r?.code ?? "unlimited", allowance: r?.allowance ?? {}, prices: r?.prices ?? {} };
}

export async function monthUsage(orgId: string, month = monthOf()): Promise<Record<string, number>> {
  const rows = await ownerDb.select({ metric: usage.metric, quantity: usage.quantity }).from(usage).where(and(eq(usage.organizationId, orgId), eq(usage.month, month)));
  return Object.fromEntries(rows.map((r) => [r.metric, Number(r.quantity)]));
}

// Cost of the part beyond the allowance, in BRL cents.
export function overageCents(metric: string, used: number, allowance: number | undefined, price: number | undefined): number {
  if (allowance === undefined || !price) return 0;
  return Math.max(0, used - allowance) / unitOf(metric) * price;
}

// null = go ahead; otherwise why not (HTTP 402).
export async function usageGate(orgId: string, metric: UsageMetric): Promise<string | null> {
  const plan = await planUsage(orgId);
  const allowance = plan.allowance[metric];
  if (allowance === undefined) return null;
  const used = (await monthUsage(orgId))[metric] ?? 0;
  if (used < allowance) return null;
  const price = plan.prices[metric];
  const budget = Number((await orgSetting(orgId, "usage.overageBudgetCents")) ?? 0);
  if (price && budget > 0) {
    let spent = 0;
    const all = await monthUsage(orgId);
    for (const m of CHARGED_METRICS) spent += overageCents(m, all[m] ?? 0, plan.allowance[m], plan.prices[m]);
    if (spent < budget) return null;
    return `this month's spending limit (${(budget / 100).toFixed(2)} BRL beyond the plan) is reached: raise it in Administration > Plan & usage`;
  }
  return `the plan "${plan.code}" includes ${fmt(metric, allowance)} of ${metric} per month, all used: upgrade the plan or allow spending beyond it in Administration > Plan & usage`;
}

const fmt = (metric: string, n: number) => (metric.endsWith("_bytes") ? `${(n / GB).toFixed(2)} GB` : `${n}`);

// Count usage; alerts org owners/admins when an allowance passes 80 % / 100 %.
export async function recordUsage(orgId: string, metric: UsageMetric, quantity: number): Promise<void> {
  if (!(quantity > 0)) return;
  const month = monthOf();
  const [row] = await ownerDb
    .insert(usage)
    .values({ organizationId: orgId, month, metric, quantity: Math.round(quantity) })
    .onConflictDoUpdate({ target: [usage.organizationId, usage.month, usage.metric], set: { quantity: sql`${usage.quantity} + ${Math.round(quantity)}`, updatedAt: sql`now()` } })
    .returning({ quantity: usage.quantity, alertedPct: usage.alertedPct });
  if (!row || !(CHARGED_METRICS as readonly string[]).includes(metric)) return;
  const allowance = (await planUsage(orgId)).allowance[metric];
  if (!allowance) return;
  const pct = (Number(row.quantity) / allowance) * 100;
  const step = pct >= 100 ? 100 : pct >= 80 ? 80 : 0;
  if (step <= row.alertedPct) return;
  // claim the alert (one replica sends it)
  const claimed = await ownerDb
    .update(usage)
    .set({ alertedPct: step })
    .where(and(eq(usage.organizationId, orgId), eq(usage.month, month), eq(usage.metric, metric), sql`${usage.alertedPct} < ${step}`))
    .returning({ m: usage.metric });
  if (!claimed.length) return;
  void alertAdmins(orgId, metric, step, Number(row.quantity), allowance).catch((e) => console.error("[usage] alert failed:", e));
}

async function alertAdmins(orgId: string, metric: string, step: number, used: number, allowance: number) {
  const admins = await ownerDb
    .select({ email: user.email })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .where(and(eq(member.organizationId, orgId), inArray(member.role, ["owner", "admin"])));
  const [org] = await ownerDb.select({ name: organization.name }).from(organization).where(eq(organization.id, orgId));
  if (!admins.length) return;
  const subject = step >= 100 ? `zc8: ${org?.name ?? "your organization"} used all of this month's ${metric}` : `zc8: ${org?.name ?? "your organization"} used ${step}% of this month's ${metric}`;
  const text = `${org?.name ?? "Your organization"} has used ${fmt(metric, used)} of the ${fmt(metric, allowance)} of ${metric} its plan includes this month (${Math.round((used / allowance) * 100)}%).\n${
    step >= 100 ? "Requests that need more are refused until next month, unless spending beyond the plan is allowed (Administration > Plan & usage).\n" : ""
  }`;
  await sendMail(admins.map((a) => a.email), subject, text);
}
