// Regenerates infra/nats-auth-dev/{device-profiles,identities}.json from Postgres, so the NATS
// services' stub resolvers (services/parser DEVICE_PROFILES, services/nats-auth + upload
// STUB_IDENTITIES) serve the real registry and real Better Auth memberships instead of
// hand-maintained fixtures. A bridge until those services query Postgres themselves (the read
// they need is exactly public.nats_device_profiles); same JSON shapes they already parse.
//
// Every id is a 32-hex subject token (apps/docs/src/content/docs/engineering/nats-design.md §2), matching what apps/api's
// /api/nats/connect now signs into browser JWTs (sub/org = subjectToken(...)).
//
// Run with: bun run scripts/export-nats-stubs.ts   (then restart parser/nats-auth/upload, or
// wait out their 60s cache)
import { eq } from "drizzle-orm";
import { subjectToken } from "@zc8/types";
import { db } from "../src/db/client";
import { member, teamMember, team } from "../src/db/auth/schema";
import { natsDeviceProfiles } from "../src/db/schema";

const OUT = new URL("../../../infra/nats-auth-dev/", import.meta.url);

async function main() {
  const rows = await db.select().from(natsDeviceProfiles);

  const deviceProfiles = Object.fromEntries(
    rows.map((r) => [
      r.device,
      {
        org: r.org,
        team: r.team,
        visibility: r.visibility,
        device_model: r.device_model,
        device_submodel: r.device_submodel,
        provider: r.provider,
      },
    ]),
  );

  // Only devices that can actually log in (have a credential) appear as NATS identities.
  const identityDevices = Object.fromEntries(
    rows.filter((r) => r.secret_sha256).map((r) => [r.device, { org: r.org, active: r.active, secret_sha256: r.secret_sha256 }]),
  );

  const members = await db.select({ userId: member.userId, orgId: member.organizationId, role: member.role }).from(member);
  const teamRows = await db
    .select({ userId: teamMember.userId, teamId: teamMember.teamId, orgId: team.organizationId })
    .from(teamMember)
    .innerJoin(team, eq(team.id, teamMember.teamId));

  const memberships: Record<string, Record<string, { role: string; teams: string[] }>> = {};
  for (const m of members) {
    const teams = teamRows.filter((t) => t.userId === m.userId && t.orgId === m.orgId).map((t) => subjectToken(t.teamId));
    (memberships[subjectToken(m.userId)] ??= {})[subjectToken(m.orgId)] = { role: m.role, teams };
  }

  await Bun.write(new URL("device-profiles.json", OUT), JSON.stringify(deviceProfiles, null, 2) + "\n");
  await Bun.write(
    new URL("identities.json", OUT),
    JSON.stringify({ devices: identityDevices, shares: {}, memberships }, null, 2) + "\n",
  );
  console.log(
    `wrote ${Object.keys(deviceProfiles).length} device profiles, ${Object.keys(identityDevices).length} device identities, ${Object.keys(memberships).length} user memberships`,
  );
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
