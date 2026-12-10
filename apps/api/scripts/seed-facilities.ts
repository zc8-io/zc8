// Installs the Facilities app (DECISIONS.md D44) on an org. Optional: open it to every member
// (--open: org_apps.config.audience = "org", same as Administration > Apps > "Every member") and give
// teams their roles -- --managers = the facilities team (triage, dispatch), --technicians = operators.
//   bun scripts/seed-facilities.ts [--org demo] [--open] [--managers manutencao] [--technicians eletrica,hidraulica]
import { and, eq, inArray } from "drizzle-orm";
import { ownerDb as db } from "../src/db/client";
import { organization } from "../src/db/auth/schema";
import { orgApps, projects, teamApps } from "../src/db/projects/schema";
import { SEED_ORG } from "./seed-identity";

const arg = (k: string) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const orgSlug = arg("org") ?? SEED_ORG;
const [org] = await db.select().from(organization).where(eq(organization.slug, orgSlug));
if (!org) throw new Error(`no org ${orgSlug}`);
await db.insert(orgApps).values({ organizationId: org.id, appSlug: "facilities" }).onConflictDoNothing();
console.log(`facilities installed on ${orgSlug}`);
if (process.argv.includes("--open")) {
  const [row] = await db.select({ config: orgApps.config }).from(orgApps).where(and(eq(orgApps.organizationId, org.id), eq(orgApps.appSlug, "facilities")));
  await db.update(orgApps).set({ config: { ...(row?.config ?? {}), audience: "org" } }).where(and(eq(orgApps.organizationId, org.id), eq(orgApps.appSlug, "facilities")));
  console.log("open to every member");
}
for (const [flag, role] of [["managers", "manager"], ["technicians", "operator"]] as const) {
  const slugs = (arg(flag) ?? "").split(",").filter(Boolean);
  if (!slugs.length) continue;
  const teams = await db.select({ id: projects.id, slug: projects.slug }).from(projects).where(and(eq(projects.organizationId, org.id), inArray(projects.slug, slugs)));
  for (const tm of teams) {
    await db.insert(teamApps).values({ teamId: tm.id, appSlug: "facilities", role, scope: { kind: "org" } }).onConflictDoUpdate({ target: [teamApps.teamId, teamApps.appSlug], set: { role } });
    console.log(`${tm.slug}: ${role}`);
  }
}
process.exit(0);
