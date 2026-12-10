// Scheduled report emails (saved reports with schedule weekly/monthly). Runs on the job leader
// (src/jobs/leader.ts) every 15 minutes; a report is due from 07:00 local time on Mondays (weekly)
// or the 1st (monthly), once per period. Each report runs in its own tenant scope (RLS).
import { and, eq, ne } from "drizzle-orm";
import { bindTenant, ownerDb, requestScope } from "../db/client";
import { organization } from "../db/auth/schema";
import { savedReports } from "../db/reports/schema";
import { registerJob } from "../jobs/leader";
import { localParts } from "./period";
import { deliverReport } from "./deliver";
import { userDeviceScope } from "../access/app-view";

const DAY = 86_400_000;

function isDue(r: typeof savedReports.$inferSelect, now: Date): boolean {
  const p = localParts(now);
  if (p.hh < 7) return false;
  const last = r.lastSentAt?.getTime() ?? 0;
  if (r.schedule === "weekly") {
    const weekday = new Date(Date.UTC(p.y, p.m, p.d)).getUTCDay(); // 1 = Monday
    return weekday === 1 && now.getTime() - last > 6 * DAY;
  }
  if (r.schedule === "monthly") {
    const lp = r.lastSentAt ? localParts(r.lastSentAt) : null;
    return p.d === 1 && !(lp && lp.y === p.y && lp.m === p.m);
  }
  return false;
}

async function runDueReports() {
  const now = new Date();
  // Cross-org scan for due work (job leader, no request): owner pool, then each runs RLS-bound.
  const due = (await ownerDb.select().from(savedReports).where(and(ne(savedReports.schedule, "none"), eq(savedReports.enabled, true)))).filter(
    (r) => r.recipients.length > 0 && isDue(r, now),
  );
  for (const r of due) {
    const [org] = await ownerDb.select({ slug: organization.slug, name: organization.name }).from(organization).where(eq(organization.id, r.organizationId));
    if (!org) continue;
    await requestScope(async () => {
      await bindTenant(r.organizationId);
      // As its author sees the org (D43): devices restricted to teams they aren't in stay out.
      const scope = await userDeviceScope(r.organizationId, r.createdBy);
      const result = await deliverReport({ orgId: r.organizationId, orgSlug: org.slug, orgName: org.name, scope }, r, r.recipients, r.id);
      // A failure is logged in reports.deliveries and not retried until the next period (no retry
      // storm every 15 minutes); "send now" in the UI re-sends.
      if (!result.ok) await ownerDb.update(savedReports).set({ lastSentAt: new Date() }).where(eq(savedReports.id, r.id));
      console.log(`[reports] scheduled "${r.name}" (${org.slug}) -> ${result.ok ? "sent" : `failed: ${result.error}`}`);
    });
  }
}

registerJob({ name: "scheduled-reports", everyMs: 15 * 60_000, run: runDueReports });
