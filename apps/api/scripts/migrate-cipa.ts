// One-time, idempotent, reversible copy of the single-tenant CIPA database (CIPA_DATABASE_URL,
// schema `safety`) into LEGACY_DATA_ORG's CIPA committee in the main database's `committees`
// schema (DECISIONS.md D8). The CIPA database is only read, never changed: rolling back is
// pointing src/safety/db.ts at it again. Re-runnable: incidents are keyed by legacy_cipa_id, KPIs
// and categories upserted.
//
// Run with: CIPA_DATABASE_URL=... bun run scripts/migrate-cipa.ts
import { eq } from "drizzle-orm";
import { db } from "../src/db/client";
import { cipaDb } from "../src/db/cipa/client";
import { incidents as oldIncidents, publicCategories as oldCategories, workKpis as oldKpis } from "../src/db/cipa/schema";
import { organization } from "../src/db/auth/schema";
import { committeeIncidents, committeePublicCategories, committeeWorkKpis } from "../src/db/committees/schema";
import { safetyCommitteeFor } from "../src/safety/db";

const slug = process.env.LEGACY_DATA_ORG;
if (!slug) throw new Error("LEGACY_DATA_ORG is not set (the org that owns the CIPA data, e.g. demo)");
const [org] = await db.select({ id: organization.id }).from(organization).where(eq(organization.slug, slug));
if (!org) throw new Error(`org "${slug}" not found`);
const c = await safetyCommitteeFor(org.id);

const [incs, kpis, cats] = await Promise.all([cipaDb.select().from(oldIncidents), cipaDb.select().from(oldKpis), cipaDb.select().from(oldCategories)]);

const insertedIncidents = incs.length
  ? await db
      .insert(committeeIncidents)
      .values(
        incs.map((i) => ({
          organizationId: org.id,
          committeeId: c.id,
          system: i.system as "work" | "public",
          year: i.year,
          month: i.month,
          day: i.day,
          severity: i.severity as "red" | "yellow",
          type: i.type,
          category: i.category,
          description: i.description,
          notes: i.notes,
          legacyCipaId: i.id,
          createdAt: new Date(i.createdAt),
        })),
      )
      .onConflictDoNothing({ target: committeeIncidents.legacyCipaId })
      .returning({ id: committeeIncidents.id })
  : [];

for (const k of kpis) {
  await db
    .insert(committeeWorkKpis)
    .values({ organizationId: org.id, committeeId: c.id, year: k.year, month: k.month, manHours: k.manHours, lostDays: k.lostDays })
    .onConflictDoUpdate({ target: [committeeWorkKpis.committeeId, committeeWorkKpis.year, committeeWorkKpis.month], set: { manHours: k.manHours, lostDays: k.lostDays } });
}
for (const cat of cats) {
  await db
    .insert(committeePublicCategories)
    .values({ organizationId: org.id, committeeId: c.id, key: cat.key, name: cat.name, color: cat.color, sortOrder: cat.sortOrder })
    .onConflictDoUpdate({ target: [committeePublicCategories.committeeId, committeePublicCategories.key], set: { name: cat.name, color: cat.color, sortOrder: cat.sortOrder } });
}

console.log(
  `CIPA -> committees (org ${slug}, committee ${c.id}): incidents ${insertedIncidents.length} new / ${incs.length} total, KPIs ${kpis.length}, categories ${cats.length}`,
);
process.exit(0);
