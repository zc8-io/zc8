// Local-dev seed: the tools/device-sim device, registered for real (public.devices +
// public.device_credentials) instead of hand-written into infra/nats-auth-dev's stub JSON. Run
// after scripts/seed-auth.ts and the registry migrations, then scripts/export-nats-stubs.ts.
//
// apps/docs/src/content/docs/engineering/nats-design.md §6: the secret is generated here, only its SHA-256 is stored, and the
// device token zd1_{device}_{secret} is printed exactly once. Idempotent: an existing device
// keeps its credential (there's no way to reprint it) -- pass --rotate to issue a new secret.
//
// Run with: bun run scripts/seed-devices.ts [--rotate]
import { and, eq } from "drizzle-orm";
import { subjectToken } from "@zc8/types";
import { db } from "../src/db/client";
import { organization } from "../src/db/auth/schema";
import { projects } from "../src/db/projects/schema";
import { deviceCredentials, devices } from "../src/db/schema";
import { issueDeviceCredential } from "../src/devices/credentials";
import { SEED_ORG } from "./seed-identity";

const SIM = { serial: "device-sim-01", model: "ws101", team: "racing" };

async function main() {
  const rotate = process.argv.includes("--rotate");
  const [org] = await db.select().from(organization).where(eq(organization.slug, SEED_ORG));
  if (!org) throw new Error(`org "${SEED_ORG}" not found -- run scripts/seed-auth.ts first`);
  const [team] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.organizationId, org.id), eq(projects.slug, SIM.team)));
  if (!team) throw new Error(`team "${SIM.team}" not found -- run scripts/seed-auth.ts first`);

  let [device] = await db.select().from(devices).where(eq(devices.serial_number, SIM.serial));
  if (!device) {
    [device] = await db
      .insert(devices)
      .values({
        organization_id: org.id,
        team_id: team.id,
        visibility: "team",
        device_model: SIM.model,
        device_type: "ip",
        serial_number: SIM.serial,
        metadata: { provider: "device-sim" },
      })
      .returning();
    console.log(`created device ${SIM.serial} (${device.id})`);
  }

  const [cred] = await db.select().from(deviceCredentials).where(eq(deviceCredentials.device_id, device.id));
  if (cred && !rotate) {
    console.log(`${SIM.serial} already has a credential -- pass --rotate to issue a new token`);
    return;
  }
  const { secret } = await issueDeviceCredential(device.id);
  const deviceToken = subjectToken(device.id);
  console.log("\nDevice token (shown once):");
  console.log(`  zd1_${deviceToken}_${secret}`);
  console.log("\ndevice-sim flags:");
  console.log(`  --org ${subjectToken(org.id)} --device ${deviceToken} --device-secret ${secret}`);
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
