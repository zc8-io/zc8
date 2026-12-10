// Read routing (DECISIONS.md D38): a device is read from the InfluxDB its output.influxdb3 service
// writes to, when that service has a read token; the most specific profile source wins; devices
// without one keep the org default (null route). Uses the local database; the rows it creates are
// removed afterwards.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";
import { ownerDb } from "../src/db/client";
import { devices } from "../src/db/schema";
import { integrationProfileServices, integrationProfileSources, integrationProfiles, outputInfluxdb3Config, services } from "../src/db/transport/schema";
import { encryptSecret } from "../src/lib/secrets";
import { routeDevices } from "../src/transport/influx-read";

const made: { services: string[]; profiles: string[] } = { services: [], profiles: [] };
let devA: string | null = null;
let devB: string | null = null;
let orgId: string;

beforeAll(async () => {
  if (!process.env.SECRETS_KEY) return;
  const two = await ownerDb.select({ id: devices.id, org: devices.organization_id }).from(devices).limit(2);
  if (two.length < 2 || two[0]!.org !== two[1]!.org) return;
  [devA, devB] = [two[0]!.id, two[1]!.id];
  orgId = two[0]!.org;
  // Two output services: an org-wide one and a device-specific one, both readable.
  const mk = async (name: string, host: string) => {
    const [s] = await ownerDb.insert(services).values({ organization_id: orgId, name, service_type: "output.influxdb3" }).returning();
    await ownerDb.insert(outputInfluxdb3Config).values({ service_id: s!.id, host, port: 8181, database: `db_${name}`, read_token: encryptSecret(`tok-${name}`) });
    const [p] = await ownerDb.insert(integrationProfiles).values({ organization_id: orgId, name: `profile ${name}` }).returning();
    await ownerDb.insert(integrationProfileServices).values({ organization_id: orgId, profile_id: p!.id, service_id: s!.id, role: "output" });
    made.services.push(s!.id);
    made.profiles.push(p!.id);
    return p!.id;
  };
  const orgWide = await mk(`rr-org-${Date.now()}`, "influx-org.test");
  const bench = await mk(`rr-bench-${Date.now()}`, "influx-bench.test");
  await ownerDb.insert(integrationProfileSources).values({ organization_id: orgId, profile_id: orgWide, kind: "organization", source_organization_id: orgId });
  await ownerDb.insert(integrationProfileSources).values({ organization_id: orgId, profile_id: bench, kind: "device", source_organization_id: orgId, device_id: devA });
});

afterAll(async () => {
  if (made.profiles.length) await ownerDb.delete(integrationProfiles).where(inArray(integrationProfiles.id, made.profiles));
  for (const id of made.services) await ownerDb.delete(services).where(eq(services.id, id));
});

describe("routeDevices", () => {
  test("device source beats org source; others get the org-wide service; both id spellings work", async () => {
    if (!devA || !devB) return;
    const r = await routeDevices([devA, devB.replaceAll("-", "")]);
    expect(r.get(devA)?.target.host).toBe("http://influx-bench.test:8181");
    expect(r.get(devA)?.target.token).toStartWith("tok-rr-bench-");
    expect(r.get(devA)?.target.database).toStartWith("db_rr-bench-");
    expect(r.get(devB)?.target.host).toBe("http://influx-org.test:8181");
  });
});
