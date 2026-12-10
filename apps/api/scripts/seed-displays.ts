// Local demo seed for the Kiosk app: installs it for the demo org and makes a "Recepção" playlist that rotates the
// Safety app's two lobby panels (D76: app pages "safety/work" and "safety/public" -- the panels belong to
// the Safety app, not to kiosk dashboards), ready to assign to a paired player. Idempotent.
//
// Run with: bun run scripts/seed-displays.ts
import { and, eq } from "drizzle-orm";
import { db } from "../src/db/client";
import { organization } from "../src/db/auth/schema";
import { orgApps } from "../src/db/projects/schema";
import { playlistItems, playlists } from "../src/db/kiosk/schema";
import { SEED_ORG } from "./seed-identity";

const [org] = await db.select().from(organization).where(eq(organization.slug, SEED_ORG));
if (!org) throw new Error(`org "${SEED_ORG}" not found -- run scripts/seed-auth.ts first`);
await db.insert(orgApps).values({ organizationId: org.id, appSlug: "kiosk" }).onConflictDoNothing();

let [pl] = await db.select().from(playlists).where(and(eq(playlists.organizationId, org.id), eq(playlists.name, "Recepção")));
if (!pl) {
  [pl] = await db.insert(playlists).values({ organizationId: org.id, name: "Recepção" }).returning();
  await db.insert(playlistItems).values([
    { playlistId: pl!.id, page: "safety/work", position: 0, durationSec: 30 },
    { playlistId: pl!.id, page: "safety/public", position: 1, durationSec: 30 },
  ]);
}
console.log(`kiosk seed: app installed, playlist "Recepção" ${pl!.id} (Safety panels)`);
process.exit(0);
