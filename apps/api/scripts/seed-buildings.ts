// Smart Buildings app (DECISIONS.md D40): installs it for an org, puts it on teams, and with --demo
// adds a demo building (2 floors, rooms + a hallway) with a generated SVG floor plan whose room
// rectangles match. Devices are never moved by this script -- mount them in the app.
// --demo-pcs (D42) fills the demo building's lab and classroom with PCs, sample software and a few
// bookings, so the software search and the schedule have something to show. Demo rooms only.
//
//   bun scripts/seed-buildings.ts [--org demo] [--teams dmv,weblab] [--demo] [--demo-pcs]
import { createHash } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { ownerDb as db } from "../src/db/client";
import { organization } from "../src/db/auth/schema";
import { orgApps, projects, teamApps } from "../src/db/projects/schema";
import { assets } from "../src/db/schema";
import { bookings, computers, placeDetails, plans, software, type Rect } from "../src/db/buildings/schema";
import { SEED_ORG } from "./seed-identity";

const arg = (k: string) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const orgSlug = arg("org") ?? SEED_ORG;
const teamSlugs = (arg("teams") ?? "").split(",").filter(Boolean);
const [org] = await db.select().from(organization).where(eq(organization.slug, orgSlug));
if (!org) throw new Error(`no org ${orgSlug}`);

await db.insert(orgApps).values({ organizationId: org.id, appSlug: "buildings" }).onConflictDoNothing();
console.log(`buildings installed on ${orgSlug}`);
if (teamSlugs.length) {
  const teams = await db.select().from(projects).where(and(eq(projects.organizationId, org.id), inArray(projects.slug, teamSlugs)));
  for (const p of teams) {
    await db.insert(teamApps).values({ teamId: p.id, appSlug: "buildings" }).onConflictDoNothing();
    console.log(`buildings on ${p.slug}`);
  }
}

if (process.argv.includes("--demo")) {
  const [exists] = await db.select({ id: assets.id }).from(assets).where(and(eq(assets.organization_id, org.id), eq(assets.asset_slug, "demo-bloco-h")));
  if (exists) console.log("demo building already there");
  else await demoBuilding();
}

async function demoBuilding() {
  const W = 1600,
    H = 900;
  const rooms: { name: string; use: string; capacity: number; area: number; r: Rect }[] = [
    { name: "H101 Sala de aula", use: "classroom", capacity: 60, area: 80, r: { x: 0.03, y: 0.06, w: 0.3, h: 0.38 } },
    { name: "H102 Laboratório IoT", use: "lab", capacity: 30, area: 70, r: { x: 0.35, y: 0.06, w: 0.3, h: 0.38 } },
    { name: "H103 Sala de reunião", use: "meeting", capacity: 12, area: 30, r: { x: 0.67, y: 0.06, w: 0.3, h: 0.38 } },
    { name: "H104 Escritório", use: "office", capacity: 8, area: 40, r: { x: 0.03, y: 0.58, w: 0.45, h: 0.36 } },
    { name: "H105 Auditório", use: "auditorium", capacity: 120, area: 140, r: { x: 0.52, y: 0.58, w: 0.45, h: 0.36 } },
  ];
  const hall: Rect = { x: 0.03, y: 0.46, w: 0.94, h: 0.1 };
  const px = (r: Rect) => ({ x: r.x * W, y: r.y * H, w: r.w * W, h: r.h * H });
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}">
<rect width="${W}" height="${H}" fill="#fafaf9"/>
<rect x="20" y="20" width="${W - 40}" height="${H - 40}" fill="none" stroke="#44403c" stroke-width="8"/>
${[...rooms.map((r) => r.r), hall]
  .map((r) => {
    const p = px(r);
    return `<rect x="${p.x}" y="${p.y}" width="${p.w}" height="${p.h}" fill="none" stroke="#57534e" stroke-width="4"/>`;
  })
  .join("\n")}
${rooms.map((r) => `<rect x="${px(r.r).x + px(r.r).w / 2 - 40}" y="${px(r.r).y + px(r.r).h - 4}" width="80" height="8" fill="#fafaf9"/>`).join("\n")}
${rooms.map((r) => `<text x="${px(r.r).x + 16}" y="${px(r.r).y + 36}" font-family="sans-serif" font-size="26" fill="#78716c">${r.name.split(" ")[0]}</text>`).join("\n")}
<text x="${W / 2}" y="${px(hall).y + px(hall).h / 2 + 9}" text-anchor="middle" font-family="sans-serif" font-size="24" fill="#a8a29e">Corredor</text>
</svg>`;

  await db.transaction(async (tx) => {
    const add = async (kind: string, name: string, slug: string, parent: string | null, extra: Partial<typeof placeDetails.$inferInsert> = {}, coords: unknown = null) => {
      const [a] = await tx.insert(assets).values({ organization_id: org.id, asset_name: name, asset_slug: slug, asset_type: kind, parent_asset_id: parent, asset_coords: coords }).returning();
      await tx.insert(placeDetails).values({ assetId: a!.id, organizationId: org.id, ...extra });
      return a!.id;
    };
    const b = await add("building", "Bloco H (demo)", "demo-bloco-h", null, { areaM2: 1800 }, { latitude: -23.6479, longitude: -46.5737 });
    const f0 = await add("floor", "Térreo", "demo-bloco-h-terreo", b, { level: 0, sort: 0 });
    const f1 = await add("floor", "1º andar", "demo-bloco-h-1", b, { level: 1, sort: 1 });
    for (const [i, r] of rooms.entries()) await add("room", r.name, `demo-bloco-h-${r.name.split(" ")[0]!.toLowerCase()}`, f1, { use: r.use, capacity: r.capacity, areaM2: r.area, shape: r.r, sort: i });
    await add("zone", "Corredor 1º andar", "demo-bloco-h-corredor-1", f1, { use: "hallway", shape: hall, sort: 99 });
    await add("room", "Recepção", "demo-bloco-h-recepcao", f0, { use: "other", capacity: 10 });
    const buf = Buffer.from(svg);
    await tx.insert(plans).values({ organizationId: org.id, assetId: f1, image: buf, imageMime: "image/svg+xml", width: W, height: H, sha: createHash("sha256").update(buf).digest("hex"), bytes: buf.length });
  });
  console.log("demo building: Bloco H (demo) with 2 floors, 7 places and a floor plan");
}

if (process.argv.includes("--demo-pcs")) {
  const rooms = await db.select({ id: assets.id, slug: assets.asset_slug }).from(assets).where(and(eq(assets.organization_id, org.id), inArray(assets.asset_slug, ["demo-bloco-h-h101", "demo-bloco-h-h102", "demo-bloco-h-h103"])));
  const id = (slug: string) => rooms.find((r) => r.slug === slug)?.id;
  const lab = id("demo-bloco-h-h102"),
    cls = id("demo-bloco-h-h101"),
    meet = id("demo-bloco-h-h103");
  if (!lab || !cls || !meet) throw new Error("run --demo first");
  const [has] = await db.select({ id: computers.id }).from(computers).where(eq(computers.spaceId, lab));
  if (has) console.log("demo PCs already there");
  else {
    const base = ["Google Chrome", "Mozilla Firefox", "Microsoft Office 365 ProPlus", "7-Zip 23.01 (x64)", "Python 3.12.4 (64-bit)", "Microsoft Visual Studio Code"];
    const labSw = [...base, "MATLAB R2024a", "Arduino IDE 2.3.2", "LTspice XVII", "Node.js 20.11.1", "Git 2.45.1", "Wireshark 4.2.5", "Docker Desktop"];
    const clsSw = [...base, "Autodesk AutoCAD 2025", "SolidWorks 2023 SP5", "GeoGebra Classic"];
    const add = async (room: string, name: string, list: string[]) => {
      const [c] = await db.insert(computers).values({ organizationId: org.id, spaceId: room, name, os: "Windows 11 Pro" }).returning({ id: computers.id });
      await db.insert(software).values(list.map((n) => ({ computerId: c!.id, organizationId: org.id, name: n, source: "manual" as const })));
    };
    for (let i = 1; i <= 12; i++) await add(lab, `PC ${String(i).padStart(2, "0")}`, i <= 8 ? labSw : base);
    for (let i = 1; i <= 4; i++) await add(cls, `Bancada ${i}`, clsSw);
    await db.update(placeDetails).set({ booking: "open" }).where(eq(placeDetails.assetId, lab));
    await db.update(placeDetails).set({ booking: "approval" }).where(inArray(placeDetails.assetId, [cls, meet]));
    const day = new Date();
    day.setHours(0, 0, 0, 0);
    const at = (d: number, h: number) => new Date(day.getTime() + d * 86_400_000 + h * 3_600_000);
    await db.insert(bookings).values([
      { organizationId: org.id, spaceId: cls, title: "Cálculo I (demo)", startsAt: at(0, 8), endsAt: at(0, 10), status: "confirmed" },
      { organizationId: org.id, spaceId: lab, title: "Sistemas embarcados (demo)", startsAt: at(0, 13), endsAt: at(0, 15.5), status: "confirmed" },
      { organizationId: org.id, spaceId: meet, title: "Reunião de projeto (demo)", startsAt: at(0, 16), endsAt: at(0, 17), status: "pending" },
      { organizationId: org.id, spaceId: lab, title: "Grupo de estudo (demo)", startsAt: at(1, 19), endsAt: at(1, 21), status: "confirmed" },
    ]);
    console.log("demo PCs: 12 in H102, 4 in H101, sample software and 4 bookings");
  }
}
process.exit(0);
