// One-time local-dev seed: a public page for the demo org (SEED_ORG) and each of its teams (TEAM_PAGES)
// -- zc8.example.com/demo and zc8.example.com/demo/{team}. Idempotent. Run after scripts/seed-auth.ts.
//
// Run with: DATABASE_URL=... bun run scripts/seed-content.ts
import { db } from "../src/db/client";
import { organization, team } from "../src/db/auth/schema";
import { projects } from "../src/db/projects/schema";
import { publicPages } from "../src/db/content/schema";
import { and, eq, isNull } from "drizzle-orm";
import { SEED_ORG } from "./seed-identity";

const TEAM_PAGES = [
  {
    slug: "racing",
    tagline: "Racing Team — telemetry from the track.",
    body: "Racing Team's Formula SAE car streams live sensor data over the same zc8 pipeline — battery, suspension, and engine telemetry in real time during every run.",
  },
  {
    slug: "maintenance",
    tagline: "Manutenção — o campus monitorado, do sensor à ordem de serviço.",
    body: "A equipe de manutenção acompanha em tempo real os equipamentos e a infraestrutura do campus — energia, água, climatização e estrutura — para agir antes da falha.",
  },
];

async function main() {
  const [org] = await db.select().from(organization).where(eq(organization.slug, SEED_ORG)).limit(1);
  if (!org) throw new Error(`org "${SEED_ORG}" not found -- run scripts/seed-auth.ts first`);

  const [existingOrgPage] = await db
    .select()
    .from(publicPages)
    .where(and(eq(publicPages.organizationId, org.id), isNull(publicPages.teamId)))
    .limit(1);
  if (!existingOrgPage) {
    await db.insert(publicPages).values({
      organizationId: org.id,
      teamId: null,
      tagline: "Demo University — smart campus, real-time.",
      body: "The university's zc8 platform decodes sensor telemetry across the whole campus — energy, water, structural, and vehicle data — in one place.",
    });
    console.log(`created org-level public page for "${SEED_ORG}"`);
  } else {
    console.log(`org-level public page for "${SEED_ORG}" already exists`);
  }

  for (const t of TEAM_PAGES) {
    const [proj] = await db
      .select({ id: projects.id, name: team.name })
      .from(projects)
      .innerJoin(team, eq(team.id, projects.id))
      .where(and(eq(projects.organizationId, org.id), eq(projects.slug, t.slug)))
      .limit(1);
    if (!proj) throw new Error(`team "${t.slug}" not found -- run scripts/seed-auth.ts first`);

    const [existingTeamPage] = await db
      .select()
      .from(publicPages)
      .where(and(eq(publicPages.organizationId, org.id), eq(publicPages.teamId, proj.id)))
      .limit(1);
    if (!existingTeamPage) {
      await db.insert(publicPages).values({ organizationId: org.id, teamId: proj.id, tagline: t.tagline, body: t.body });
      console.log(`created team-level public page for "${t.slug}"`);
    } else {
      console.log(`team-level public page for "${t.slug}" already exists`);
    }
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
