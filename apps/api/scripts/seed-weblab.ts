// D36 seed (apps/docs/src/content/docs/engineering/decisions.md): the demo org's WebLab team with a simulated tank level rig open to
// every org member (students). Idempotent -- safe to rerun. The rig runs on the API's simulator
// (driver "sim") until its ESP32 is connected; switch it with PATCH .../rigs/:id { driver, deviceId }.
//
//   bun scripts/seed-weblab.ts [--org demo]
import { syncVocabulary } from "../src/registry/vocabulary";
import { and, eq } from "drizzle-orm";
import { ownerDb as db } from "../src/db/client";
import { organization, team } from "../src/db/auth/schema";
import { orgApps, projects, teamApps } from "../src/db/projects/schema";
import { rigs, type RigKind } from "../src/db/weblab/schema";
import { deviceModelSensors, deviceModels, deviceVendors } from "../src/db/schema";
import { KINDS } from "../src/weblab/kinds";
import { SEED_ORG } from "./seed-identity";

const i = process.argv.indexOf("--org");
const orgSlug = i > 0 ? process.argv[i + 1]! : SEED_ORG;
const [org] = await db.select().from(organization).where(eq(organization.slug, orgSlug));
if (!org) throw new Error(`no org ${orgSlug}`);

let [p] = await db.select().from(projects).where(and(eq(projects.organizationId, org.id), eq(projects.slug, "weblab")));
if (!p) {
  const id = Bun.randomUUIDv7();
  await db.insert(team).values({ id, name: "WebLab", organizationId: org.id, createdAt: new Date() });
  [p] = await db.insert(projects).values({ id, organizationId: org.id, slug: "weblab", displayName: { en: "WebLab", pt: "WebLab" } }).returning();
  console.log(`created team ${orgSlug}/weblab`);
}
await db.insert(orgApps).values({ organizationId: org.id, appSlug: "weblab" }).onConflictDoNothing();
await db.insert(teamApps).values({ teamId: p!.id, appSlug: "weblab", label: "WebLab" }).onConflictDoNothing();

// The ESP32 rig models (platform catalog): register a rig's ESP32 with one of these, then switch the
// rig to driver "device". Their frames decode with go-parse devices/imt/weblab.go.
// the wl_* sensor types and their units come from the decoders' vocabulary (D86)
await syncVocabulary(db);
let [vendor] = await db.select().from(deviceVendors).where(eq(deviceVendors.code, "imt"));
if (!vendor) [vendor] = await db.insert(deviceVendors).values({ code: "imt", name: "IMT" }).returning();
for (const kind of Object.keys(KINDS) as RigKind[]) {
  const spec = KINDS[kind];
  let [m] = await db.select().from(deviceModels).where(eq(deviceModels.code, spec.deviceModel));
  if (!m) [m] = await db.insert(deviceModels).values({ vendor_id: vendor!.id, code: spec.deviceModel, name: `WebLab ${kind} (ESP32)`, device_type: "ip", description: `WebLab rig "${kind}": ESP32 over NATS` }).returning();
  for (const sensor of [...spec.values.map((v) => v[2]), "wl_epoch"]) await db.insert(deviceModelSensors).values({ device_model_id: m!.id, sensor_type: sensor }).onConflictDoNothing();
}
console.log("catalog: weblab_tank, weblab_stepper, weblab_thermal");

const ensureRig = async (kind: RigKind, name: string, description: string) => {
  const [have] = await db.select().from(rigs).where(and(eq(rigs.teamId, p!.id), eq(rigs.kind, kind)));
  if (have) return;
  await db.insert(rigs).values({ organizationId: org.id, teamId: p!.id, name, description, kind, audience: "org", driver: "sim", params: { ...KINDS[kind].defaults } });
  console.log(`created the ${kind} rig (simulated, open to the org)`);
};
await ensureRig("stepper", "Motor de passo", "Motor de passo com driver de micropasso: controle de posição (perfil trapezoidal) ou de velocidade. Encoder no eixo.");
await ensureRig("thermal", "Câmara térmica", "Câmara com resistência (PWM) e ventilador; temperatura do ar por PT100. Controle manual ou PID.");

const [rig] = await db.select().from(rigs).where(and(eq(rigs.teamId, p!.id), eq(rigs.kind, "tank")));
if (!rig) {
  await db.insert(rigs).values({
    organizationId: org.id,
    teamId: p!.id,
    name: "Controle de nível",
    description: "Dois tanques: a bomba leva água do reservatório ao tanque superior, que escoa de volta pela válvula. Sensor ultrassônico no topo.",
    kind: "tank",
    audience: "org",
    driver: "sim",
    params: { ...KINDS.tank.defaults },
  });
  console.log("created the tank level rig (simulated, open to the org)");
}
console.log("WebLab ready: /" + orgSlug + "/weblab/weblab");
process.exit(0);
