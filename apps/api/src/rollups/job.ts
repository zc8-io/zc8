// Keeps rollups.device_days (DECISIONS.md D46; src/data/rollups.ts) fresh, once per local day after
// 01:00, per org with the Energy or Water Center installed:
//   1. recompute the last RECHECK_DAYS closed days from InfluxDB, bypassing every cache -- readings
//      that arrived late (radio retries, gateways back online) correct the stored day, and a changed
//      day is marked revised so browsers re-read it;
//   2. fill whatever the dashboards show and isn't stored yet (5 closed months of counters for the
//      cost history, last month onward for demand profiles and water) -- after a restart or for a
//      new meter, the first viewer then reads Postgres instead of waiting on InfluxDB.
// Older corrections (an SD-card backfill weeks later): scripts/rollups-recompute.ts.
import { eq, inArray } from "drizzle-orm";
import { addDays } from "@zc8/types";
import { bindTenant, ownerDb, requestScope } from "../db/client";
import { organization } from "../db/auth/schema";
import { orgApps } from "../db/projects/schema";
import { registerJob } from "../jobs/leader";
import { centerPeriod, forgetShared } from "../data/aggregates";
import { dailyCounter, dailyQ15, recompute } from "../data/rollups";
import { listMeters } from "../energy/overview";
import { waterUnits } from "../water/overview";
import { localDayKey, localMidnightUtc, localParts } from "../reports/period";

const RECHECK_DAYS = 3;
type Org = { orgId: string; orgSlug: string };

// What one org's dashboards read, per sensor type: which devices, and how.
export async function targets(org: Org, apps: Set<string>) {
  const out: { kind: "counter" | "q15"; sensorType: string; ids: string[]; fillFrom: (p: ReturnType<typeof centerPeriod>) => string }[] = [];
  const monthsBack = (p: ReturnType<typeof centerPeriod>) => {
    const { y, m } = localParts(new Date(`${p.today}T12:00:00Z`));
    return localDayKey(localMidnightUtc(y, m - 5, 1).getTime());
  };
  if (apps.has("energy")) {
    const meters = await listMeters(org.orgId);
    out.push({ kind: "counter", sensorType: "energy_a_plus", ids: meters.filter((m) => m.energy).map((m) => m.deviceId), fillFrom: monthsBack });
    out.push({ kind: "q15", sensorType: "power_p_total", ids: meters.filter((m) => m.power).map((m) => m.deviceId), fillFrom: (p) => p.lastMonthStart });
  }
  if (apps.has("water")) {
    const { meters } = await waterUnits(org.orgId);
    out.push({ kind: "counter", sensorType: "pulse_count", ids: meters.map((m) => m.deviceId), fillFrom: (p) => p.lastMonthStart });
  }
  return out.filter((t) => t.ids.length);
}

// Recompute from..to (closed days) for every rolled-up sensor of the org -- or only `onlyIds`
// (late data for a few meters, src/rollups/late.ts); returns days revised.
export async function refreshOrg(org: Org, apps: Set<string>, from: string, to: string, onlyIds?: Set<string>) {
  let revised = 0;
  for (const t of await targets(org, apps)) {
    const ids = onlyIds ? t.ids.filter((id) => onlyIds.has(id)) : t.ids;
    if (ids.length) revised += await recompute(org, t.kind, ids, t.sensorType, from, to);
  }
  if (revised) {
    forgetShared(`rollup-rev|${org.orgId}`);
    forgetShared(`energy-days|${org.orgId}|`);
    forgetShared(`energy-month|${org.orgId}|`);
    forgetShared(`water-days|${org.orgId}|`);
  }
  return revised;
}

async function fillOrg(org: Org, apps: Set<string>) {
  const p = centerPeriod();
  const yesterday = addDays(p.today, -1);
  for (const t of await targets(org, apps)) {
    if (t.kind === "counter") await dailyCounter(org, t.ids, t.sensorType, t.fillFrom(p), yesterday);
    else await dailyQ15(org, t.ids, t.sensorType, t.fillFrom(p), yesterday);
  }
}

// Orgs with the Energy or Water Center installed, and which of the two.
// Cross-org scan for due work (job leader, no request): owner pool, then each org runs RLS-bound.
export async function rollupOrgs() {
  const rows = await ownerDb
    .select({ orgId: orgApps.organizationId, app: orgApps.appSlug, slug: organization.slug })
    .from(orgApps)
    .innerJoin(organization, eq(organization.id, orgApps.organizationId))
    .where(inArray(orgApps.appSlug, ["energy", "water"]));
  const orgs = new Map<string, { slug: string; apps: Set<string> }>();
  for (const r of rows) {
    const o = orgs.get(r.orgId) ?? { slug: r.slug, apps: new Set<string>() };
    o.apps.add(r.app);
    orgs.set(r.orgId, o);
  }
  return orgs;
}

const doneFor = new Map<string, string>(); // orgId -> local day already processed
async function run() {
  const now = new Date();
  if (localParts(now).hh < 1) return; // let the night's late readings arrive first
  const today = localDayKey(now.getTime());
  for (const [orgId, o] of await rollupOrgs()) {
    if (doneFor.get(orgId) === today) continue;
    const org = { orgId, orgSlug: o.slug };
    const started = Date.now();
    try {
      await requestScope(async () => {
        await bindTenant(orgId);
        const revised = await refreshOrg(org, o.apps, addDays(today, -RECHECK_DAYS), addDays(today, -1));
        await fillOrg(org, o.apps);
        console.log(`[rollups] ${o.slug}: ${revised} day(s) revised, history filled in ${((Date.now() - started) / 1000).toFixed(1)} s`);
      });
      doneFor.set(orgId, today);
    } catch (err) {
      console.error(`[rollups] ${o.slug} failed (retried in 15 min):`, (err as Error).message);
    }
  }
}

registerJob({ name: "rollups", everyMs: 15 * 60_000, run });
