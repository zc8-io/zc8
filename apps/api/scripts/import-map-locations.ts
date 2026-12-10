// One-time (idempotent) import of the static map positions -- @zc8/assets locations.ts
// (hand-placed lat/lng + optional icon per asset) -- into the registry: assets.asset_coords
// {latitude, longitude} and assets.map_icon (DECISIONS.md D15). Only fills assets that have no
// coordinates yet, so positions edited in the registry afterwards are never overwritten.
//
// Run with: bun run scripts/import-map-locations.ts
import { and, eq, isNull } from "drizzle-orm";
import { ASSET_LOCATIONS } from "@zc8/assets/locations";
import { db } from "../src/db/client";
import { assets } from "../src/db/schema";

let filled = 0;
let skipped = 0;
for (const [id, loc] of Object.entries(ASSET_LOCATIONS)) {
  const res = await db
    .update(assets)
    .set({ asset_coords: { latitude: loc.lat, longitude: loc.lng }, map_icon: loc.icon ?? null, updated_at: new Date() })
    .where(and(eq(assets.id, id), isNull(assets.asset_coords)))
    .returning({ id: assets.id });
  if (res.length) filled++;
  else skipped++;
}
console.log(`map locations: ${filled} imported, ${skipped} skipped (already positioned or unknown asset)`);
process.exit(0);
