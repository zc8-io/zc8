// Recompute an org's daily rollups (DECISIONS.md D46) for a range of closed days, from InfluxDB --
// after readings for old days arrived late (an SD-card backfill, a gateway that was offline for
// weeks). Days whose value changes are marked revised, so browsers re-read them.
//   bun scripts/rollups-recompute.ts --org demo --from 2026-10-01 --to 2026-11-18
import { eq } from "drizzle-orm";
import { isDayKey } from "@zc8/types";
import { ownerDb } from "../src/db/client";
import { organization } from "../src/db/auth/schema";
import { orgApps } from "../src/db/projects/schema";
import { refreshOrg } from "../src/rollups/job";

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const slug = arg("org");
const from = arg("from");
const to = arg("to");
if (!slug || !isDayKey(from) || !isDayKey(to) || from > to) {
  console.error("usage: bun scripts/rollups-recompute.ts --org <slug> --from YYYY-MM-DD --to YYYY-MM-DD");
  process.exit(1);
}
const [org] = await ownerDb.select({ id: organization.id }).from(organization).where(eq(organization.slug, slug));
if (!org) throw new Error(`no org ${slug}`);
const apps = new Set((await ownerDb.select({ app: orgApps.appSlug }).from(orgApps).where(eq(orgApps.organizationId, org.id))).map((r) => r.app));
const revised = await refreshOrg({ orgId: org.id, orgSlug: slug }, apps, from, to);
console.log(`${slug} ${from}..${to}: ${revised} day(s) revised`);
process.exit(0);
