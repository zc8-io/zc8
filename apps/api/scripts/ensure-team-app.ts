// Ensure a team exists in an org and uses an app (idempotent). Creates the Better Auth team row and
// its projects companion row the same way src/lib/auth.ts's afterCreateTeam hook does, then
// enables the app for the team (projects.team_apps). The org must have the app installed.
//
//   bun scripts/ensure-team-app.ts --org demo --team security --name "Security" --app cameras
//   bun scripts/ensure-team-app.ts --org demo --team racing --app race --label "Race analysis"
import { and, eq } from "drizzle-orm";
import { ownerDb as db } from "../src/db/client";
import { organization, team } from "../src/db/auth/schema";
import { orgApps, projects, teamApps } from "../src/db/projects/schema";
import { isAppSlug } from "@zc8/types";

const arg = (k: string) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const orgSlug = arg("org");
const teamSlug = arg("team");
const app = arg("app");
if (!orgSlug || !teamSlug || !app || !isAppSlug(app)) {
  console.error("usage: --org <slug> --team <slug> [--name <display name>] --app <app slug> [--label <menu label>]");
  process.exit(1);
}

const [org] = await db.select().from(organization).where(eq(organization.slug, orgSlug));
if (!org) throw new Error(`no org ${orgSlug}`);
const [installed] = await db.select().from(orgApps).where(and(eq(orgApps.organizationId, org.id), eq(orgApps.appSlug, app)));
if (!installed) throw new Error(`org ${orgSlug} doesn't have the ${app} app installed`);

let [p] = await db.select().from(projects).where(and(eq(projects.organizationId, org.id), eq(projects.slug, teamSlug)));
if (!p) {
  const name = arg("name") ?? teamSlug;
  const id = Bun.randomUUIDv7();
  await db.insert(team).values({ id, name, organizationId: org.id, createdAt: new Date() });
  [p] = await db.insert(projects).values({ id, organizationId: org.id, slug: teamSlug, displayName: { en: name, pt: arg("name-pt") ?? name } }).returning();
  console.log(`created team ${orgSlug}/${teamSlug}`);
}
await db
  .insert(teamApps)
  .values({ teamId: p!.id, appSlug: app, label: arg("label") ?? null })
  .onConflictDoNothing();
console.log(`team ${orgSlug}/${teamSlug} uses ${app}`);
process.exit(0);
