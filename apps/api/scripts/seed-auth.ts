// One-time local-dev seed: 1 org (SEED_ORG, default "demo"), its teams (TEAMS below), 1 user, admin of all of them --
// exercises the real Better Auth integration (src/lib/auth.ts) end to end. Idempotent:
// re-running skips whatever already exists instead of erroring, so adding a team to TEAMS and
// re-running only creates the new one.
//
// Run with: DATABASE_URL=... bun run scripts/seed-auth.ts
import { auth } from "../src/lib/auth";
import { db } from "../src/db/client";
import { orgApps, teamApps, projects } from "../src/db/projects/schema";
import { APP_SLUGS } from "@zc8/types";
import { plans, subscription } from "../src/db/billing/schema";
import {
  member as memberTable,
  user as userTable,
  organization as organizationTable,
  team as teamTable,
  teamMember as teamMemberTable,
} from "../src/db/auth/schema";
import { eq, and } from "drizzle-orm";
import { SEED_ADMIN_EMAIL, SEED_ORG, SEED_ORG_NAME, SEED_TECH_EMAIL } from "./seed-identity";

const ORG_SLUG = SEED_ORG;
const ORG_NAME = SEED_ORG_NAME;
// Teams are groups of org members (auth.member) -- a team never has a member who isn't in its
// org. `modules` = the team-scoped apps enabled for it (projects.project_modules rows), which is
// what decides which apps the team's members get (src/access/apps.ts). Org-scoped apps belong
// here too: maintenance uses the campus-wide maps/reports without those moving under its URL.
const TEAMS = [
  { slug: "racing", displayName: { en: "Racing Team", pt: "Racing Team" }, modules: ["telemetry", "live"] },
  { slug: "maintenance", displayName: { en: "Maintenance", pt: "Manutenção" }, modules: ["live", "maps", "reports"] },
] as const;

// A plain org member (role "member", not admin) on the maintenance team only -- proves access
// narrows to what that team uses: maps/reports/live, no safety/devices/query/telemetry.
// Demo password for the seeded users: SEED_PASSWORD, else a random one printed below (none is kept in the repo).
const USER_PASSWORD = process.env.SEED_PASSWORD || crypto.randomUUID().slice(0, 13);
const TECH = { email: SEED_TECH_EMAIL, password: USER_PASSWORD, name: "Técnico Manutenção", team: "maintenance" };
const USER_EMAIL = SEED_ADMIN_EMAIL;
const USER_NAME = "Demo Admin";

async function main() {
  // 1. User (sign-up is idempotent-ish at the app layer here -- catch "already exists").
  let userId: string;
  const signUp = await auth.api.signUpEmail({
    body: { email: USER_EMAIL, password: USER_PASSWORD, name: USER_NAME },
  }).catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    if (!message.includes("already exists") && !message.includes("USER_ALREADY_EXISTS")) throw err;
    return null;
  });
  if (signUp) {
    userId = signUp.user.id;
    console.log(`created user ${USER_EMAIL} (${userId})`);
  } else {
    const [existing] = await db.select().from(userTable).where(eq(userTable.email, USER_EMAIL)).limit(1);
    if (!existing) throw new Error(`sign-up said "already exists" but no user row found for ${USER_EMAIL}`);
    userId = existing.id;
    console.log(`user ${USER_EMAIL} already exists (${userId})`);
  }

  // Platform admin (Better Auth admin plugin's user.role) -- creating organizations is
  // platform-admin-only (src/lib/auth.ts allowUserToCreateOrganization). Set before signing in so
  // the session below already carries it.
  // Demo accounts are created server-side, not through a verification link: mark them verified
  // (Better Auth requires a verified email to accept invitations).
  await db.update(userTable).set({ role: "admin", emailVerified: true }).where(eq(userTable.id, userId));

  // Everything past this point needs to act "as" userId -- the organization plugin's API
  // methods read the acting user from a session, not a plain argument, so build a fake
  // headers object the only way better-auth's server-side API accepts for this: a real
  // session row read back via getSession-compatible internal helpers isn't exposed, so we
  // mint one through signInEmail instead and reuse its Set-Cookie session token as the
  // Authorization context for every subsequent call.
  const signIn = await auth.api.signInEmail({
    body: { email: USER_EMAIL, password: USER_PASSWORD },
    asResponse: true,
  });
  const setCookie = signIn.headers.get("set-cookie") ?? "";
  const sessionCookie = setCookie.split(";")[0];
  if (!sessionCookie) throw new Error("sign-in did not return a session cookie");
  const headers = new Headers({ cookie: sessionCookie });

  // 2. Organization.
  let orgId: string;
  const [org] = await db.select().from(organizationTable).where(eq(organizationTable.slug, ORG_SLUG)).limit(1);
  if (org) {
    orgId = org.id;
    console.log(`org "${ORG_SLUG}" already exists (${orgId})`);
  } else {
    const created = await auth.api.createOrganization({
      body: { name: ORG_NAME, slug: ORG_SLUG, userId },
      headers,
    });
    if (!created) throw new Error("createOrganization returned nothing");
    orgId = created.id;
    console.log(`created org "${ORG_SLUG}" (${orgId})`);
  }

  // createOrganization makes the creating user its owner automatically; nothing more to do
  // for membership here.

  // Every subsequent organization-plugin call (createTeam, etc.) is scoped to the session's
  // *active* organization, not an explicit orgId argument -- set it once.
  await auth.api.setActiveOrganization({ body: { organizationId: orgId }, headers });

  // 2b. Plans (the catalog) + this org's subscription. The org is the paying customer
  // (src/db/billing/schema.ts); -1 = unlimited.
  await db
    .insert(plans)
    .values([
      { code: "free", name: "Free", maxTeams: 1, maxMembers: 5, maxDevices: 10, maxDeviceGroups: 2, maxPlayers: 0, maxDomains: 0, includedApps: ["maps", "live"] },
      { code: "pro", name: "Pro", maxTeams: 10, maxMembers: 50, maxDevices: 500, maxDeviceGroups: 50, maxPlayers: 5, maxDomains: 3, selfService: true },
      { code: "enterprise", name: "Enterprise" },
    ])
    .onConflictDoNothing();
  const [existingSub] = await db.select().from(subscription).where(eq(subscription.referenceId, orgId)).limit(1);
  // The afterCreateOrganization hook (src/lib/auth.ts) starts every org on "free" -- the demo
  // tenant is enterprise.
  if (!existingSub) {
    await db.insert(subscription).values({ plan: "enterprise", referenceId: orgId, status: "active", periodStart: new Date() });
  } else if (existingSub.plan !== "enterprise") {
    await db.update(subscription).set({ plan: "enterprise" }).where(eq(subscription.id, existingSub.id));
  }
  console.log(`org "${ORG_SLUG}" on enterprise`);

  // 3. Installed apps -- the whole catalog for the demo tenant (projects.org_apps).
  await db
    .insert(orgApps)
    .values(APP_SLUGS.map((appSlug) => ({ organizationId: orgId, appSlug })))
    .onConflictDoNothing();
  console.log(`org "${ORG_SLUG}" apps: ${APP_SLUGS.join(", ")}`);

  // 4. Teams (+ each one's projects.schema.ts metadata row and enabled modules).
  const teamIds: Record<string, string> = {};
  for (const t of TEAMS) teamIds[t.slug] = await seedTeam(t, orgId, userId, headers);

  // 5. Non-admin technician: org member first (a team only holds org members), then team.
  const techId = await ensureUser(TECH.email, TECH.password, TECH.name);
  await db.update(userTable).set({ emailVerified: true }).where(eq(userTable.id, techId));
  const [techMember] = await db
    .select()
    .from(memberTable)
    .where(and(eq(memberTable.organizationId, orgId), eq(memberTable.userId, techId)))
    .limit(1);
  if (!techMember) {
    await auth.api.addMember({ body: { userId: techId, organizationId: orgId, role: "member" }, headers });
    console.log(`added ${TECH.email} to org "${ORG_SLUG}" as member`);
  }
  const techTeamId = teamIds[TECH.team];
  const [techInTeam] = await db
    .select()
    .from(teamMemberTable)
    .where(and(eq(teamMemberTable.teamId, techTeamId), eq(teamMemberTable.userId, techId)))
    .limit(1);
  if (!techInTeam) {
    await auth.api.addTeamMember({ body: { teamId: techTeamId, userId: techId }, headers });
    console.log(`added ${TECH.email} to team "${TECH.team}"`);
  }

  console.log("\nSeed complete:");
  console.log(`  org:   ${ORG_SLUG} (${orgId})`);
  console.log(`  teams: ${TEAMS.map((t) => t.slug).join(", ")}`);
  console.log(`  user:  ${USER_EMAIL} / ${USER_PASSWORD}  (owner)`);
  console.log(`  user:  ${TECH.email} / ${TECH.password}  (member, ${TECH.team} only)`);
}

async function ensureUser(email: string, password: string, name: string): Promise<string> {
  const [existing] = await db.select().from(userTable).where(eq(userTable.email, email)).limit(1);
  if (existing) return existing.id;
  const { user } = await auth.api.signUpEmail({ body: { email, password, name } });
  console.log(`created user ${email} (${user.id})`);
  return user.id;
}

async function seedTeam(t: (typeof TEAMS)[number], orgId: string, userId: string, headers: Headers): Promise<string> {
  let teamId: string;
  const [team] = await db
    .select()
    .from(teamTable)
    .where(and(eq(teamTable.organizationId, orgId), eq(teamTable.name, t.slug)))
    .limit(1);
  if (team) {
    teamId = team.id;
    console.log(`team "${t.slug}" already exists (${teamId})`);
  } else {
    const createdTeam = await auth.api.createTeam({ body: { name: t.slug, organizationId: orgId }, headers });
    teamId = createdTeam.id;
    console.log(`created team "${t.slug}" (${teamId})`);
  }

  // createTeam does NOT auto-add its creator as a team_member (only the organization plugin's
  // auto-generated *default* team does that) -- found by checking the row after seeding once
  // without this call and seeing team_member empty.
  const [existingTeamMember] = await db
    .select()
    .from(teamMemberTable)
    .where(and(eq(teamMemberTable.teamId, teamId), eq(teamMemberTable.userId, userId)))
    .limit(1);
  if (!existingTeamMember) {
    await auth.api.addTeamMember({ body: { teamId, userId }, headers });
    console.log(`added ${USER_EMAIL} to team "${t.slug}"`);
  }

  // The afterCreateTeam hook creates the projects row from the team name; make sure slug and
  // display name are the seeded ones either way.
  await db
    .insert(projects)
    .values({ id: teamId, organizationId: orgId, slug: t.slug, displayName: t.displayName })
    .onConflictDoUpdate({ target: projects.id, set: { slug: t.slug, displayName: t.displayName } });

  // Row existence = enabled (see project_modules' own header); onConflictDoNothing keeps re-runs
  // idempotent. Never deletes -- disabling a module stays a deliberate manual step.
  await db
    .insert(teamApps)
    .values(t.modules.map((appSlug) => ({ teamId, appSlug })))
    .onConflictDoNothing();
  console.log(`team "${t.slug}" modules: ${t.modules.join(", ")}`);
  return teamId;
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
