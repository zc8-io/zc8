// D79 step 4: the shadow baseline -- storage routes equal to how reads work today. For every org with no
// route yet, one org-wide route per data class to the install's default source (service_id null: the
// org's input.influxdb3 service, else infra.json / INFLUXDB_HOST), valid since 1970. The readers then
// compare (shadow) and every disagreement is a device read elsewhere today (a read-token service, D38).
// Moving a class to a new home afterwards = a new route with a later valid_from (Integrations > Data storage).
//
//   bun scripts/seed-storage-routes.ts            # dry run: prints what it would create
//   bun scripts/seed-storage-routes.ts --apply
import { SQL } from "bun";
import { DATA_CLASS_CODES } from "@zc8/types";

const apply = process.argv.includes("--apply");
const db = new SQL(process.env.DATABASE_URL!);
const orgs = await db`select o.id, o.slug from auth.organization o where not exists (select 1 from transport.storage_routes r where r.organization_id = o.id) order by o.slug`;
for (const o of orgs as { id: string; slug: string }[]) {
  console.log(`${apply ? "create" : "would create"}: ${o.slug} -> ${DATA_CLASS_CODES.join(", ")} = install default, since 1970`);
  if (apply)
    for (const cls of DATA_CLASS_CODES)
      await db`insert into transport.storage_routes (organization_id, data_class, service_id, valid_from, note)
               values (${o.id}, ${cls}, null, '1970-01-01T00:00:00Z', 'D79 shadow baseline: where reads come from today')`;
}
if (!orgs.length) console.log("every org already has routes; nothing to do");
await db.close();
