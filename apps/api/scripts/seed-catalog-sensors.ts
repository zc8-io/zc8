// Backfills public.device_model_sensors (the catalog's "sensor types this model emits") from what
// the registry already knows: every distinct sensor_type registered on a device of that model.
// Idempotent; re-run after importing new devices. Units/value types can then be refined in the
// platform console's Catalog section.
//
// Run with: bun run scripts/seed-catalog-sensors.ts
import { sql } from "drizzle-orm";
import { db } from "../src/db/client";

const result = await db.execute(sql`
  insert into public.device_model_sensors (device_model_id, sensor_type)
  select distinct m.id, s.sensor_type
  from public.sensors s
  join public.devices d on d.id = s.device_id
  join public.device_models m on m.code = d.device_model
  on conflict (device_model_id, sensor_type) do nothing
`);
console.log(`catalog: ${(result as unknown as { count?: number }).count ?? 0} model sensor types added`);
process.exit(0);
