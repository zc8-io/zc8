// Plan limits for an organization (src/db/billing/schema.ts): the plan of its newest
// active/trialing subscription. No subscription = the "free" plan's limits; no "free" plan row
// either = unlimited (-1), so a fresh database without billing seeds never locks anyone out.
import { and, count, desc, eq, inArray } from "drizzle-orm";
import { deviceGroups, devices } from "../db/schema";
import { players } from "../db/kiosk/schema";
import { db } from "../db/client";
import { plans, subscription, type Plan } from "../db/billing/schema";
import { orgApps, orgDomains, projects, teamApps } from "../db/projects/schema";
import { APP_SLUGS } from "@zc8/types";

export type PlanLimits = Pick<Plan, "code" | "maxTeams" | "maxMembers" | "maxDevices" | "maxDeviceGroups" | "maxPlayers" | "maxDomains" | "whiteLabel" | "sites" | "includedApps">;

const UNLIMITED: PlanLimits = {
  code: "unlimited",
  maxTeams: -1,
  maxMembers: -1,
  maxDevices: -1,
  maxDeviceGroups: -1,
  maxPlayers: -1,
  maxDomains: -1,
  whiteLabel: true,
  sites: true,
  includedApps: null,
};

export async function getOrgLimits(organizationId: string): Promise<PlanLimits> {
  const [row] = await db
    .select({ plan: plans })
    .from(subscription)
    .innerJoin(plans, eq(plans.code, subscription.plan))
    .where(and(eq(subscription.referenceId, organizationId), inArray(subscription.status, ["active", "trialing"])))
    .orderBy(desc(subscription.createdAt))
    .limit(1);
  if (row) return row.plan;
  const [free] = await db.select().from(plans).where(eq(plans.code, "free"));
  return free ?? UNLIMITED;
}

// Better Auth's limit hooks take a plain number; -1 (unlimited) has to become a number it can
// compare against.
export const asHookLimit = (n: number) => (n < 0 ? Number.MAX_SAFE_INTEGER : n);

// Make the org's installed apps match its plan: install every included app, uninstall (and
// disable on every team) anything the plan no longer includes. Run on org creation and on every
// plan change, so entitlement always follows the subscription.
// How an app starts when a plan installs it: xEV Charging is open to every member (D60) -- anyone
// in the org charges their car without joining a team; an admin can still narrow it.
const DEFAULT_APP_CONFIG: Partial<Record<string, Record<string, unknown>>> = { ev: { audience: "org" } };

export async function syncPlanApps(organizationId: string): Promise<void> {
  const limits = await getOrgLimits(organizationId);
  const included = limits.includedApps ?? APP_SLUGS;
  await db.transaction(async (tx) => {
    if (included.length) {
      await tx.insert(orgApps).values(included.map((appSlug) => ({ organizationId, appSlug, config: DEFAULT_APP_CONFIG[appSlug] ?? {} }))).onConflictDoNothing();
    }
    const excluded = APP_SLUGS.filter((a) => !included.includes(a));
    if (excluded.length) {
      const orgTeams = tx.select({ id: projects.id }).from(projects).where(eq(projects.organizationId, organizationId));
      await tx.delete(teamApps).where(and(inArray(teamApps.appSlug, excluded), inArray(teamApps.teamId, orgTeams)));
      await tx.delete(orgApps).where(and(eq(orgApps.organizationId, organizationId), inArray(orgApps.appSlug, excluded)));
    }
  });
}

// D13: plan limits on things Better Auth doesn't count itself. Returns an error message when
// creating one more `kind` would exceed the org's plan, else null. (Teams and members are
// enforced by Better Auth's own maximumTeams/membershipLimit hooks.)
export async function checkLimit(organizationId: string, kind: "devices" | "deviceGroups" | "players" | "domains"): Promise<string | null> {
  const limits = await getOrgLimits(organizationId);
  const max = { devices: limits.maxDevices, deviceGroups: limits.maxDeviceGroups, players: limits.maxPlayers, domains: limits.maxDomains }[kind];
  if (max < 0) return null;
  const table = { devices, deviceGroups, players, domains: orgDomains }[kind];
  const orgCol = { devices: devices.organization_id, deviceGroups: deviceGroups.organization_id, players: players.organizationId, domains: orgDomains.organizationId }[kind];
  const [row] = await db.select({ n: count() }).from(table).where(eq(orgCol, organizationId));
  const used = row?.n ?? 0;
  if (used < max) return null;
  const label = { devices: "devices", deviceGroups: "device groups", players: "kiosk players", domains: "custom domains" }[kind];
  return `plan "${limits.code}" allows ${max} ${label} (in use: ${used})`;
}

// Set an org's plan (latest subscription row, or a new one) and resync its installed apps. Used by
// the platform console and org-request approval; a payment provider's webhook will call it too
// (src/billing/providers).
export async function setOrgPlan(orgId: string, planCode: string): Promise<void> {
  const [current] = await db
    .select()
    .from(subscription)
    .where(eq(subscription.referenceId, orgId))
    .orderBy(desc(subscription.createdAt))
    .limit(1);
  if (current) {
    await db.update(subscription).set({ plan: planCode, status: "active", updatedAt: new Date() }).where(eq(subscription.id, current.id));
  } else {
    await db.insert(subscription).values({ plan: planCode, referenceId: orgId, status: "active", periodStart: new Date() });
  }
  await syncPlanApps(orgId);
}
