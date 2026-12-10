// Local demo seed for the transport layer (src/db/transport/schema.ts): the payload providers,
// the demo org's existing InfluxDB as an output.influxdb3 service (what services/output/data-influxdb3
// writes today: iot_sensors) and an input.influxdb3 service (what the timeseries API reads, from
// infra.json), plus a default profile "Org → InfluxDB" fed by the whole organization. Secrets are
// encrypted with SECRETS_KEY. Idempotent.
//
// Run with: bun run scripts/seed-transport.ts   (after seed-auth.ts)
import { and, eq, sql } from "drizzle-orm";
import { issueServiceCredential } from "../src/transport/credentials";
import { db } from "../src/db/client";
import { organization } from "../src/db/auth/schema";
import {
  inputInfluxdb3Config,
  integrationProfileServices,
  integrationProfileSources,
  integrationProfiles,
  outputInfluxdb3Config,
  serviceProviders,
  services,
} from "../src/db/transport/schema";
import { encryptSecret } from "../src/lib/secrets";
import { config } from "../src/config";
import { SEED_ORG } from "./seed-identity";

await db
  .insert(serviceProviders)
  .values([
    { code: "chirpstackv4", display_name: "ChirpStack v4", is_lns: true, default_subscribe_topics: ["application/+/device/+/event/up"] },
    { code: "everynet", display_name: "Everynet", is_lns: true, default_subscribe_topics: ["everynet/+/uplink"] },
    { code: "ttn", display_name: "The Things Network", is_lns: true, default_subscribe_topics: ["v3/+/devices/+/up"] },
    { code: "custom", display_name: "Custom / direct (IP devices)", is_lns: false, default_subscribe_topics: [] },
  ])
  .onConflictDoNothing();

const [org] = await db.select().from(organization).where(eq(organization.slug, SEED_ORG));
if (!org) throw new Error(`org "${SEED_ORG}" not found -- run scripts/seed-auth.ts first`);

const target = config.influxdb.orgs[SEED_ORG];
if (!target) throw new Error(`infra.json has no influxdb org "${SEED_ORG}"`);
const url = new URL(target.host);
// The writer and the reader may hold different InfluxDB tokens: infra.json's is the timeseries
// API's (read); the writer's is INFLUXDB_WRITE_TOKEN, else INFLUXDB_TOKEN (the repo-root .env
// token services/output/data-influxdb3 used before it read the transport tables).
const base = {
  host: url.hostname,
  port: Number(url.port || (url.protocol === "https:" ? 443 : 8181)),
  use_tls: url.protocol === "https:",
  database: process.env.INFLUXDB_DATABASE ?? "iot_sensors",
};
const writeToken = process.env.INFLUXDB_WRITE_TOKEN ?? process.env.INFLUXDB_TOKEN ?? target.token;
const readToken = target.token;

async function ensureService(name: string, service_type: "output.influxdb3" | "input.influxdb3") {
  const [existing] = await db.select().from(services).where(and(eq(services.organization_id, org.id), eq(services.name, name)));
  if (existing) return existing.id;
  const [svc] = await db.insert(services).values({ organization_id: org.id, name, service_type }).returning({ id: services.id });
  if (service_type === "output.influxdb3")
    await db.insert(outputInfluxdb3Config).values({ service_id: svc.id, ...base, token: writeToken ? encryptSecret(writeToken) : null });
  else await db.insert(inputInfluxdb3Config).values({ service_id: svc.id, ...base, token: readToken ? encryptSecret(readToken) : null });
  console.log(`created ${service_type} "${name}"`);
  return svc.id;
}

const outId = await ensureService("InfluxDB (escrita)", "output.influxdb3");
await ensureService("InfluxDB (leitura)", "input.influxdb3");

let [profile] = await db
  .select()
  .from(integrationProfiles)
  .where(and(eq(integrationProfiles.organization_id, org.id), eq(integrationProfiles.name, "Org → InfluxDB")));
if (!profile) {
  [profile] = await db
    .insert(integrationProfiles)
    .values({ organization_id: org.id, name: "Org → InfluxDB", description: "Todos os dispositivos da organização para o InfluxDB do campus" })
    .returning();
  await db.insert(integrationProfileServices).values({ organization_id: org.id, profile_id: profile.id, service_id: outId, role: "output" });
  await db
    .insert(integrationProfileSources)
    .values({ organization_id: org.id, profile_id: profile.id, kind: "organization", source_organization_id: org.id });
  console.log('created profile "Org → InfluxDB" (source: whole org)');
}
// Every service needs a NATS identity (transport.service_credentials) -- backfill any without.
const missing = await db.execute(sql`
  select s.id from transport.services s
  left join transport.service_credentials c on c.service_id = s.id
  where c.service_id is null`);
for (const row of missing as unknown as { id: string }[]) await issueServiceCredential(db, row.id);
console.log(`service NATS identities issued: ${(missing as unknown as unknown[]).length}`);
console.log("transport seed complete");
process.exit(0);
