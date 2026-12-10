// Irrigation app (DECISIONS.md D51) for an org: installs the app, creates the Agro team (no members --
// add them in Administration > Teams) with a manager grant over its own sites, and an example
// "Soccer field" site: a 105 x 68 m pitch with 5 m run-off, three irrigation zones (west, center,
// east) behind one valve each, 21 pop-up sprinklers on laterals, the water source, pump, main
// hydrometer and pressure point. The org's real soil probes, valve controller and weather station
// are placed on it when they exist (EM500-SMTC, LNV3-SM3DL, LNV3-SVC, Khomp EMW104); move or swap
// them in the editor. Nothing about a device is assumed: soil depths come from the registry's
// sensor names ("Depth 10cm"), never invented; zone moisture targets are left for the team to set.
// Idempotent: an existing "Soccer field" site is left alone.
//   bun scripts/seed-irrigation.ts [--org demo]
import { and, eq, inArray } from "drizzle-orm";
import { ownerDb as db } from "../src/db/client";
import { organization, team } from "../src/db/auth/schema";
import { orgApps, projects, teamApps } from "../src/db/projects/schema";
import { assets, devices, sensors } from "../src/db/schema";
import { elements, sites, type ElementConfig, type ElementKind, type Pipe, type Zone } from "../src/db/irrigation/schema";
import { slugify } from "../src/lib/slug";
import { SEED_ORG } from "./seed-identity";

const i = process.argv.indexOf("--org");
const orgSlug = i > 0 ? process.argv[i + 1]! : SEED_ORG;
const [org] = await db.select().from(organization).where(eq(organization.slug, orgSlug));
if (!org) throw new Error(`no org ${orgSlug}`);

let [p] = await db.select().from(projects).where(and(eq(projects.organizationId, org.id), eq(projects.slug, "agro")));
if (!p) {
  const id = Bun.randomUUIDv7();
  await db.insert(team).values({ id, name: "Agro", organizationId: org.id, createdAt: new Date() });
  [p] = await db.insert(projects).values({ id, organizationId: org.id, slug: "agro", displayName: { en: "Agro", pt: "Agro" } }).returning();
  console.log(`created team ${orgSlug}/agro (no members)`);
}
await db.insert(orgApps).values({ organizationId: org.id, appSlug: "irrigation" }).onConflictDoNothing();
await db.insert(teamApps).values({ teamId: p!.id, appSlug: "irrigation", label: "Irrigação", role: "manager", scope: { kind: "owned" } }).onConflictDoNothing();
console.log("irrigation installed; agro manages its own sites");

const NAME = "Soccer field";
const [have] = await db.select({ id: sites.id }).from(sites).where(and(eq(sites.organizationId, org.id), eq(sites.name, NAME)));
if (have) {
  console.log(`"${NAME}" already exists: left alone`);
  process.exit(0);
}

const taken = new Set((await db.select({ s: assets.asset_slug }).from(assets).where(eq(assets.organization_id, org.id))).map((r) => r.s));
const slug = (name: string) => {
  const base = slugify(name);
  let s = base;
  for (let n = 2; taken.has(s); n++) s = `${base}-${n}`;
  taken.add(s);
  return s;
};
const asset = async (name: string, type: string, parent: string | null) =>
  (await db.insert(assets).values({ organization_id: org.id, team_id: p!.id, asset_name: name, asset_slug: slug(type === "field" ? name : `${NAME} ${name}`), asset_type: type, parent_asset_id: parent }).returning({ id: assets.id }))[0]!.id;

const W = 115;
const L = 78;
const fieldAsset = await asset(NAME, "field", null);
const [site] = await db
  .insert(sites)
  .values({ organizationId: org.id, teamId: p!.id, name: NAME, description: "Example layout: three zones, 21 pop-up sprinklers. Edit it to match the real field.", background: "soccer", widthM: W, lengthM: L, assetId: fieldAsset })
  .returning();

type El = { id: string; kind: ElementKind; name: string; x: number; y: number; deviceId?: string | null; config?: ElementConfig };
const els: El[] = [];
const add = (kind: ElementKind, name: string, x: number, y: number, extra: Partial<El> = {}) => {
  const e: El = { id: Bun.randomUUIDv7(), kind, name, x, y, ...extra };
  els.push(e);
  return e;
};

// Real devices, when the org has them.
const devs = await db.select().from(devices).where(and(eq(devices.organization_id, org.id), inArray(devices.device_model, ["em500_smtc", "lnv3_sm3dl", "lnv3_svc", "nit21li_emw104"])));
const byModel = (m: string) => devs.filter((d) => d.device_model === m);
const svc = byModel("lnv3_svc")[0];
const weather = byModel("nit21li_emw104")[0];
const sm3dl = byModel("lnv3_sm3dl")[0];
const smtc = byModel("em500_smtc");
const depthsOf = async (deviceId: string) => {
  const rows = await db.select({ id: sensors.id, name: sensors.sensor_name }).from(sensors).where(and(eq(sensors.device_id, deviceId), eq(sensors.sensor_type, "soil_moisture_raw")));
  const out: Record<string, number> = {};
  for (const r of rows) {
    const cm = /(\d+)\s*cm/i.exec(r.name ?? "")?.[1];
    if (cm) out[r.id] = Number(cm);
  }
  return out;
};

// Supply: source -> pump -> main hydrometer -> pressure point, along the west run-off.
const source = add("source", "Water supply", 2.5, 39);
const pump = add("pump", "Pump", 2.5, 30);
const meter = add("hydrometer", "Main meter", 2.5, 21, svc ? { deviceId: svc.id, config: { litersPerPulse: 1 } } : { config: { litersPerPulse: 1 } });
const pressure = add("pressure", "Line pressure", 2.5, 12);
const zonesDef = [
  { key: "west", name: "Zone 1 · West", color: "#0ea5e9", x0: 5, x1: 40 },
  { key: "center", name: "Zone 2 · Center", color: "#22c55e", x0: 40, x1: 75 },
  { key: "east", name: "Zone 3 · East", color: "#f59e0b", x0: 75, x1: 110 },
];
const pipes: Pipe[] = [
  { id: "p-src-pump", from: source.id, to: pump.id },
  { id: "p-pump-meter", from: pump.id, to: meter.id },
  { id: "p-meter-press", from: meter.id, to: pressure.id },
];
const zones: Zone[] = [];
const ys = [12, 39, 66];
zonesDef.forEach((z, zi) => {
  const valve = add("valve", `Valve ${zi + 1}`, (z.x0 + z.x1) / 2, 2.5, svc ? { deviceId: svc.id, config: { channel: zi + 1 } } : {});
  pipes.push({ id: `p-main-v${zi + 1}`, from: pressure.id, to: valve.id, bends: [[2.5, 2.5]] });
  // Two laterals per zone, from the valve down the field.
  const xs = zi === 1 ? [z.x0 + 5, (z.x0 + z.x1) / 2, z.x1 - 5] : [z.x0 + 8.75, z.x1 - 8.75];
  for (const [li, x] of xs.entries()) {
    let prev = valve.id;
    for (const [si, y] of ys.entries()) {
      const s = add("sprinkler", `S${zi + 1}.${li + 1}.${si + 1}`, x, y, { config: { radius: 15, arc: 360 } });
      pipes.push({ id: `p-${s.id.slice(-8)}`, from: prev, to: s.id, ...(si === 0 ? { bends: [[x, 2.5]] } : {}) });
      prev = s.id;
    }
  }
  zones.push({ id: `z-${z.key}`, name: z.name, color: z.color, polygon: [[z.x0, 5], [z.x1, 5], [z.x1, 73], [z.x0, 73]], valve: valve.id, meter: null, targetMin: null, targetMax: null });
});
if (smtc[0]) add("soil", "Soil probe West", 22, 30, { deviceId: smtc[0].id });
if (sm3dl) add("soil", "Soil profile Center", 57.5, 30, { deviceId: sm3dl.id, config: { depths: await depthsOf(sm3dl.id) } });
if (smtc[1]) add("soil", "Soil probe East", 93, 48, { deviceId: smtc[1].id });
if (weather) add("weather", "Weather station", 112, 5, { deviceId: weather.id });

for (const e of els) {
  const assetId = ["sprinkler", "valve", "pump", "tank", "source"].includes(e.kind) ? await asset(e.name, e.kind, fieldAsset) : null;
  await db.insert(elements).values({ id: e.id, organizationId: org.id, siteId: site!.id, kind: e.kind, name: e.name, x: e.x, y: e.y, assetId, deviceId: e.deviceId ?? null, config: e.config ?? {} });
}
await db.update(sites).set({ pipes, zones }).where(eq(sites.id, site!.id));
console.log(`created "${NAME}": ${els.length} elements, ${zones.length} zones, ${pipes.length} pipes; devices placed: ${els.filter((e) => e.deviceId).length}`);
process.exit(0);
