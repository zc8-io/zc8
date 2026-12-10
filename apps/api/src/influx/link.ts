// D79 step 3: an InfluxDB service (Integrations > Services, input.influxdb3 / output.influxdb3) linked to a
// registered InfluxDB 3 server (transport.influx_instances) instead of a typed host and token. The link
// copies the server's address and its encrypted token into the service's own config columns -- the Go
// adapters (services/output/data-influxdb3) and the read path keep reading those, unchanged -- and every
// change to the server is copied again (syncLinkedServices), which restarts the adapters (updated_at).
//
// Who may link what: an org links its own servers (any database on them), or a platform server's database
// that a platform admin assigned to the org -- never another database of a shared server.
import { and, eq, inArray, or } from "drizzle-orm";
import { ownerDb } from "../db/client";
import { influxDatabases, influxInstances, inputInfluxdb3Config, outputInfluxdb3Config, services } from "../db/transport/schema";
import { decryptSecret } from "../lib/secrets";
import { listDatabases } from "./client";

export const INFLUX_SERVICE_TYPES = new Set(["input.influxdb3", "output.influxdb3"]);

function address(url: string) {
  const u = new URL(url);
  const tls = u.protocol === "https:";
  return { host: u.hostname, port: Number(u.port || (tls ? 443 : 80)), use_tls: tls };
}

// The config columns a link sets, or why the org may not use that server/database. The token stays
// encrypted as stored (same SECRETS_KEY format the service columns use).
export async function resolveLink(orgId: string, instanceId: string, database: unknown): Promise<{ error: string } | Record<string, unknown>> {
  const [i] = await ownerDb.select().from(influxInstances).where(eq(influxInstances.id, instanceId));
  if (!i) return { error: "unknown InfluxDB server" };
  if (typeof database !== "string" || !database) return { error: "pick the server's database" };
  if (i.organization_id === null) {
    const [d] = await ownerDb
      .select({ id: influxDatabases.id })
      .from(influxDatabases)
      .where(and(eq(influxDatabases.instance_id, i.id), eq(influxDatabases.name, database), eq(influxDatabases.organization_id, orgId)));
    if (!d) return { error: `the platform hasn't assigned database "${database}" on ${i.name} to this organization` };
  } else if (i.organization_id !== orgId) {
    return { error: "unknown InfluxDB server" };
  } else {
    const live = await listDatabases({ url: i.url, token: i.token ? decryptSecret(i.token) : null }).catch(() => null);
    if (live && !live.some((d) => d.name === database && !d.deleted)) return { error: `${i.name} has no database "${database}"` };
  }
  return { instance_id: i.id, ...address(i.url), token: i.token, database };
}

// After a server's address or token changed: copy them into every linked service and restart its adapter.
export async function syncLinkedServices(instanceId: string) {
  const [i] = await ownerDb.select().from(influxInstances).where(eq(influxInstances.id, instanceId));
  if (!i) return;
  const now = new Date();
  const ids: string[] = [];
  for (const table of [outputInfluxdb3Config, inputInfluxdb3Config]) {
    const rows = await ownerDb
      .update(table)
      .set({ ...address(i.url), token: i.token, updated_at: now })
      .where(eq(table.instance_id, i.id))
      .returning({ id: table.service_id });
    ids.push(...rows.map((r) => r.id));
  }
  if (ids.length) await ownerDb.update(services).set({ updated_at: now }).where(inArray(services.id, ids));
}

// Services linked to a server (by link) or pointing at it by hand (same host/port) -- optionally only those
// using one database. Names, for "still used by ..." messages.
export async function servicesOn(instanceId: string, database?: string, activeOnly = true) {
  const [i] = await ownerDb.select().from(influxInstances).where(eq(influxInstances.id, instanceId));
  if (!i) return [];
  const a = address(i.url);
  const out = new Set<string>();
  for (const table of [outputInfluxdb3Config, inputInfluxdb3Config]) {
    const rows = await ownerDb
      .select({ name: services.name, active: services.is_active, database: table.database })
      .from(table)
      .innerJoin(services, eq(services.id, table.service_id))
      .where(or(eq(table.instance_id, i.id), and(eq(table.host, a.host), eq(table.port, a.port))));
    for (const r of rows) if ((!database || r.database === database) && (!activeOnly || r.active)) out.add(r.name);
  }
  return [...out];
}
