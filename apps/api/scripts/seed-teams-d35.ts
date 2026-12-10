// D35 seed (apps/docs/src/content/docs/engineering/decisions.md): the demo org's DMV and NSPI teams. Idempotent -- safe to rerun.
//
//   DMV  -- Energy Center + Water Center grants on the team's own devices (?team=dmv; D43),
//           and its own TV content: a dashboard with an energy widget for DMV's meters, in a "DMV"
//           playlist (pair the TV in the Displays app and pick that playlist).
//   NSPI -- Industry Process (team app): production lines of assets (blocks) + their devices.
//
// Also gives the maintenance team the whole org in Energy and Water Center as managers (D43): it
// looks after every meter and keeps the settings.
//
// --demo additionally creates an NSPI pilot assembly line: team assets (feeder, conveyor, robots,
// vision inspection, packing), a KS3000 Wi-Fi power meter registered on each (no data until real
// meters report under those devices), and the line with the blocks in order. Never in production.
//
//   bun scripts/seed-teams-d35.ts [--org demo] [--demo]
import { and, eq } from "drizzle-orm";
import type { AppRole, GrantScope } from "@zc8/types";
import { ownerDb as db } from "../src/db/client";
import { organization, team } from "../src/db/auth/schema";
import { orgApps, projects, teamApps } from "../src/db/projects/schema";
import { assets, deviceModelSensors, deviceModels, devices, sensors } from "../src/db/schema";
import { dashboards, playlistItems, playlists } from "../src/db/kiosk/schema";
import { lines, lineSteps } from "../src/db/manufacturing/schema";
import { SEED_ORG } from "./seed-identity";

const arg = (k: string) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const orgSlug = arg("org") ?? SEED_ORG;
const demo = process.argv.includes("--demo");

const [org] = await db.select().from(organization).where(eq(organization.slug, orgSlug));
if (!org) throw new Error(`no org ${orgSlug}`);

async function ensureTeam(slug: string, name: string) {
  let [p] = await db.select().from(projects).where(and(eq(projects.organizationId, org!.id), eq(projects.slug, slug)));
  if (!p) {
    const id = Bun.randomUUIDv7();
    await db.insert(team).values({ id, name, organizationId: org!.id, createdAt: new Date() });
    [p] = await db.insert(projects).values({ id, organizationId: org!.id, slug, displayName: { en: name, pt: name } }).returning();
    console.log(`created team ${orgSlug}/${slug}`);
  }
  return p!;
}

async function ensureApp(teamId: string, app: string, label: string | null, grant: { role: AppRole; scope: GrantScope } = { role: "viewer", scope: { kind: "owned" } }) {
  const [installed] = await db.select().from(orgApps).where(and(eq(orgApps.organizationId, org!.id), eq(orgApps.appSlug, app)));
  if (!installed) {
    await db.insert(orgApps).values({ organizationId: org!.id, appSlug: app });
    console.log(`installed ${app} for ${orgSlug}`);
  }
  await db.insert(teamApps).values({ teamId, appSlug: app, label, ...grant }).onConflictDoNothing();
}

const dmv = await ensureTeam("dmv", "DMV");
const nspi = await ensureTeam("nspi", "NSPI");
await ensureApp(dmv.id, "energy", "Energia DMV");
await ensureApp(dmv.id, "water", "Água DMV");
await ensureApp(nspi.id, "manufacturing", "Manufacturing", { role: "operator", scope: { kind: "owned" } });
console.log("DMV uses energy + water; NSPI uses manufacturing");

// Maintenance looks after the whole campus: org-wide managers of Energy and Water Center.
const [maint] = await db.select().from(projects).where(and(eq(projects.organizationId, org.id), eq(projects.slug, "maintenance")));
if (maint)
  for (const app of ["energy", "water"]) {
    await ensureApp(maint.id, app, null, { role: "manager", scope: { kind: "org" } });
    await db.update(teamApps).set({ role: "manager", scope: { kind: "org" } }).where(and(eq(teamApps.teamId, maint.id), eq(teamApps.appSlug, app)));
  }

// DMV's TV: dashboard + playlist (the "main" Recepção playlist is untouched).
let [dash] = await db.select().from(dashboards).where(and(eq(dashboards.organizationId, org.id), eq(dashboards.slug, "energia-dmv")));
if (!dash) {
  [dash] = await db
    .insert(dashboards)
    .values({
      organizationId: org.id,
      teamId: dmv.id,
      slug: "energia-dmv",
      title: "Energia — DMV",
      visibility: "org",
      spec: { widgets: [{ type: "energy", title: "Energia — DMV", teamId: dmv.id }] },
    })
    .returning();
  console.log("created dashboard energia-dmv");
}
let [pl] = await db.select().from(playlists).where(and(eq(playlists.organizationId, org.id), eq(playlists.name, "DMV")));
if (!pl) {
  [pl] = await db.insert(playlists).values({ organizationId: org.id, name: "DMV" }).returning();
  await db.insert(playlistItems).values({ playlistId: pl!.id, dashboardId: dash!.id, position: 0, durationSec: 60 });
  console.log("created playlist DMV");
}

if (demo) {
  const BLOCKS = [
    { slug: "nspi-alimentador", name: "Alimentador de peças", type: "feeder" },
    { slug: "nspi-esteira-1", name: "Esteira 1", type: "conveyor" },
    { slug: "nspi-robo-solda-r1", name: "Robô de solda R1", type: "robot" },
    { slug: "nspi-robo-manipulador-r2", name: "Robô manipulador R2", type: "robot" },
    { slug: "nspi-inspecao-visao", name: "Inspeção por visão", type: "inspection" },
    { slug: "nspi-embalagem", name: "Embalagem", type: "packing" },
  ];
  const ensureAsset = async (slug: string, name: string, type: string, parent: string | null) => {
    const [a] = await db.select().from(assets).where(and(eq(assets.organization_id, org!.id), eq(assets.asset_slug, slug)));
    if (a) return a;
    const [row] = await db.insert(assets).values({ organization_id: org!.id, team_id: nspi.id, asset_slug: slug, asset_name: name, asset_type: type, parent_asset_id: parent }).returning();
    return row!;
  };
  const plant = await ensureAsset("nspi-planta-piloto", "NSPI — Planta piloto", "plant", null);
  const [model] = await db.select().from(deviceModels).where(eq(deviceModels.code, "ks3000_wifi"));
  const types = model ? (await db.select({ t: deviceModelSensors.sensor_type }).from(deviceModelSensors).where(eq(deviceModelSensors.device_model_id, model.id))).map((r) => r.t) : [];
  const blockIds: string[] = [];
  for (const b of BLOCKS) {
    const a = await ensureAsset(b.slug, b.name, b.type, plant.id);
    blockIds.push(a.id);
    const serial = `${b.slug}-meter`;
    let [d] = await db.select().from(devices).where(and(eq(devices.organization_id, org.id), eq(devices.serial_number, serial)));
    if (!d && model) {
      [d] = await db.insert(devices).values({ organization_id: org.id, team_id: nspi.id, visibility: "team", device_model: "ks3000_wifi", device_type: "ip", serial_number: serial, asset_id: a.id }).returning();
      if (types.length) await db.insert(sensors).values(types.map((t) => ({ organization_id: org.id, device_id: d!.id, sensor_type: t })));
    }
  }
  let [line] = await db.select().from(lines).where(and(eq(lines.teamId, nspi.id), eq(lines.name, "Linha de montagem 1")));
  if (!line) {
    [line] = await db.insert(lines).values({ organizationId: org.id, teamId: nspi.id, name: "Linha de montagem 1", description: "Planta piloto: alimentação → solda → manipulação → inspeção → embalagem" }).returning();
    await db.insert(lineSteps).values(blockIds.map((assetId, position) => ({ organizationId: org.id, lineId: line!.id, assetId, position })));
  }
  console.log(`NSPI demo: ${BLOCKS.length} blocks, ${model ? BLOCKS.length : 0} meters, line "${line!.name}"`);
}
process.exit(0);
