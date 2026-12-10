// Warehouse app (DECISIONS.md D39): installs it for an org, puts it on teams, sets the org's
// numbering, and with --demo adds a small storeroom tree and a few items (one linked to a real device).
//
//   bun scripts/seed-inventory.ts [--org demo] [--prefix DEMO-] [--teams iot,racing,dmv] [--demo]
import { registerPlace } from "../src/places/register";
import { and, eq, inArray } from "drizzle-orm";
import { ownerDb as db } from "../src/db/client";
import { organization } from "../src/db/auth/schema";
import { orgApps, projects, teamApps } from "../src/db/projects/schema";
import { devices } from "../src/db/schema";
import { items, locations, movements, settings } from "../src/db/inventory/schema";
import { formatCode } from "../src/routes/inventory";
import { SEED_ORG } from "./seed-identity";

const arg = (k: string) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const orgSlug = arg("org") ?? SEED_ORG;
const prefix = arg("prefix") ?? `${orgSlug.toUpperCase()}-`;
const teamSlugs = (arg("teams") ?? "iot,racing,dmv,weblab").split(",").filter(Boolean);
const [org] = await db.select().from(organization).where(eq(organization.slug, orgSlug));
if (!org) throw new Error(`no org ${orgSlug}`);

await db.insert(orgApps).values({ organizationId: org.id, appSlug: "inventory" }).onConflictDoNothing();
await db.insert(settings).values({ organizationId: org.id, codePrefix: prefix, codeDigits: 6 }).onConflictDoNothing();
const teams = await db.select().from(projects).where(and(eq(projects.organizationId, org.id), inArray(projects.slug, teamSlugs)));
for (const p of teams) {
  await db.insert(teamApps).values({ teamId: p.id, appSlug: "inventory", label: "Inventário" }).onConflictDoNothing();
  console.log(`inventory on ${p.slug}`);
}

if (process.argv.includes("--demo")) {
  const [exists] = await db.select({ id: items.id }).from(items).where(eq(items.organizationId, org.id)).limit(1);
  if (exists) {
    console.log("demo: org already has items -- skipped");
    process.exit(0);
  }
  // D93: places come from Smart Buildings' tree (registerPlace); Inventory keeps only storage inside them
  const place = (kind: "site" | "building" | "room", name: string, parentId: string | null, teamId: string | null = null) =>
    registerPlace(db, { orgId: org.id, kind, name, parentId, teamId });
  const store = async (name: string, kind: "cabinet" | "shelf" | "bin" | "other", placeId: string, code: string | null, teamId: string | null = null) =>
    (await db.insert(locations).values({ organizationId: org.id, name, kind, placeId, code, teamId }).returning())[0]!;
  const campus = await place("site", "Campus São Caetano", null);
  const blocoH = await place("building", "Bloco H", campus.id);
  const almox = await place("room", "Almoxarifado central", blocoH.id);
  const shelfA = await store("Prateleira A", "shelf", almox.id, "H-ALM-A");
  const shelfB = await store("Prateleira B", "shelf", almox.id, "H-ALM-B");
  const iot = teams.find((p) => p.slug === "iot");
  const labIotRoom = iot ? await place("room", "Laboratório IoT", blocoH.id, iot.id) : null;
  const labIot = iot && labIotRoom ? await store("Laboratório IoT (bancada)", "other", labIotRoom.id, "H-IOT", iot.id) : null;

  const [dev] = await db.select({ id: devices.id }).from(devices).where(and(eq(devices.organization_id, org.id), eq(devices.kind, "end_device"))).limit(1);
  let seq = 1;
  const add = async (v: Partial<typeof items.$inferInsert> & { name: string }) => {
    const [it] = await db.insert(items).values({ organizationId: org.id, code: formatCode(prefix, 6, seq++), ...v }).returning();
    await db.insert(movements).values({ organizationId: org.id, itemId: it!.id, kind: "created", toStatus: it!.status, toLocationId: it!.locationId });
  };
  await add({ name: "Multímetro Fluke 179", category: "Instrumento", manufacturer: "Fluke", model: "179", serialNumber: "47120391", locationId: shelfA.id });
  await add({ name: "Osciloscópio 100 MHz", category: "Instrumento", manufacturer: "Rigol", model: "DS1104Z", serialNumber: "DS1ZA2041", locationId: shelfA.id, rfidEpc: "E28068940000500A1B2C3D4E" });
  await add({ name: "Fonte de bancada 30 V 5 A", category: "Instrumento", manufacturer: "Minipa", model: "MPL-3305M", locationId: shelfB.id });
  await add({ name: "Notebook de campo", category: "Informática", manufacturer: "Dell", model: "Latitude 5440", serialNumber: "7QK9JX3", locationId: shelfB.id, value: "6890.00", acquiredAt: "2025-03-10" });
  if (iot && labIot)
    await add({ name: "Sensor LoRaWAN (reserva)", category: "Sensor", teamId: iot.id, locationId: labIot.id, deviceId: dev?.id ?? null, manufacturer: "Milesight" });
  await db.update(settings).set({ nextSeq: seq }).where(eq(settings.organizationId, org.id));
  console.log(`demo: ${seq - 1} items`);
}
process.exit(0);
