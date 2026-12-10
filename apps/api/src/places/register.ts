// D93/D94: one way in for each kind of node in the asset tree (public.assets, one id space):
//   places     -- registerPlace, called by Smart Buildings only (its managers create the place tree): site > building >
//                 floor > room / zone, and outdoor areas. Sites, buildings and areas may have an outline (boundary).
//   points     -- registerPoint: a measurement point ("Water inlet - Bloco A") in a place or in equipment. Created by
//                 whoever installs a meter (Devices). No Inventory item, no placement history: it doesn't move.
//   equipment  -- registerEquipment, called by Inventory and by the apps that model equipment (Irrigation,
//                 Manufacturing, Test benches, the registry API). The database gives every equipment its Inventory
//                 item (trigger inventory.zc8_equipment_item) and starts its placement history (asset_placements).
// Devices are installed on any of them (D86); a device's location follows device -> asset -> place (locate.ts).
import { and, eq, sql } from "drizzle-orm";
import { db } from "../db/client";
import { assets, MAPPED_PLACE_KINDS, PLACE_KINDS, type GeoPolygon, type PlaceKind } from "../db/schema";
import { slugify } from "../lib/slug";

type Tx = Pick<typeof db, "select" | "insert" | "update" | "execute">;

export class PlaceError extends Error {
  constructor(message: string, public status = 400) {
    super(message);
  }
}

// Where each place kind may sit (null = at the top, as a site). Areas are outdoor: a field, a parking lot, a rooftop.
export const PLACE_PARENTS: Record<PlaceKind, (PlaceKind | null)[]> = {
  site: [null],
  building: ["site", null],
  floor: ["building"],
  room: ["floor", "building"],
  zone: ["floor", "building", "area"],
  area: ["site", "building", "area", null],
};

async function uniqueSlug(tx: Tx, orgId: string, name: string) {
  const base = slugify(name) || "asset";
  for (let i = 1; i < 500; i++) {
    const slug = i === 1 ? base : `${base}-${i}`;
    const [hit] = await tx.select({ id: assets.id }).from(assets).where(and(eq(assets.organization_id, orgId), eq(assets.asset_slug, slug)));
    if (!hit) return slug;
  }
  return `${base}-${Bun.randomUUIDv7().slice(-8)}`;
}

async function parentOf(tx: Tx, orgId: string, id: string | null | undefined) {
  if (!id) return null;
  const [p] = await tx.select({ id: assets.id, category: assets.category, type: assets.asset_type }).from(assets).where(and(eq(assets.organization_id, orgId), eq(assets.id, id)));
  if (!p) throw new PlaceError("the parent isn't part of this organization");
  return p;
}

export function placeParentProblem(kind: PlaceKind, parent: { category: string | null; type: string | null } | null): string | null {
  const allowed = PLACE_PARENTS[kind];
  if (!parent) return allowed.includes(null) ? null : `a ${kind} must be inside a ${allowed.filter(Boolean).join(" or ")}`;
  if (parent.category !== "place") return "a place can only be inside another place";
  return allowed.includes(parent.type as PlaceKind) ? null : `a ${kind} can't be inside a ${parent.type ?? "place"} (allowed: ${allowed.map((a) => a ?? "nothing").join(", ")})`;
}

// A place's outline: one closed ring of 3 to 500 [lng, lat] points (the first repeated at the end, or closed here).
export function normalizeBoundary(kind: string, b: unknown): GeoPolygon | null {
  if (b === null || b === undefined) return null;
  if (!(MAPPED_PLACE_KINDS as readonly string[]).includes(kind)) throw new PlaceError(`only a ${MAPPED_PLACE_KINDS.join(", ")} has an outline`);
  const g = b as { type?: unknown; coordinates?: unknown };
  const ring = g?.type === "Polygon" && Array.isArray(g.coordinates) && Array.isArray(g.coordinates[0]) ? (g.coordinates[0] as unknown[]) : null;
  if (!ring) throw new PlaceError("boundary: a GeoJSON Polygon");
  const pts = ring.map((p) => (Array.isArray(p) && p.length >= 2 ? [Number(p[0]), Number(p[1])] : [NaN, NaN]) as [number, number]);
  if (pts.some(([x, y]) => !Number.isFinite(x) || !Number.isFinite(y) || Math.abs(x) > 180 || Math.abs(y) > 90)) throw new PlaceError("boundary: [lng, lat] points");
  const first = pts[0]!, last = pts.at(-1)!;
  if (first[0] !== last[0] || first[1] !== last[1]) pts.push([first[0], first[1]]);
  if (pts.length < 4 || pts.length > 501) throw new PlaceError("boundary: 3 to 500 points");
  return { type: "Polygon", coordinates: [pts] };
}

export type PlaceInput = { orgId: string; kind: PlaceKind; name: string; parentId?: string | null; teamId?: string | null; coords?: unknown; boundary?: unknown };

export async function registerPlace(tx: Tx, i: PlaceInput) {
  if (!(PLACE_KINDS as readonly string[]).includes(i.kind)) throw new PlaceError(`kind: one of ${PLACE_KINDS.join(", ")}`);
  const parent = await parentOf(tx, i.orgId, i.parentId);
  const problem = placeParentProblem(i.kind, parent);
  if (problem) throw new PlaceError(problem);
  const boundary = normalizeBoundary(i.kind, i.boundary);
  const [row] = await tx
    .insert(assets)
    .values({
      organization_id: i.orgId,
      team_id: i.teamId ?? null,
      asset_name: i.name.trim(),
      asset_slug: await uniqueSlug(tx, i.orgId, i.name),
      asset_type: i.kind,
      category: "place",
      parent_asset_id: parent?.id ?? null,
      asset_coords: (i.coords as never) ?? null,
      boundary,
    })
    .returning();
  return row!;
}

// A measurement point: in a place or in equipment (a panel's circuit), never at the top.
export type PointInput = { orgId: string; name: string; parentId: string; teamId?: string | null; coords?: unknown; type?: string | null };

export async function registerPoint(tx: Tx, i: PointInput) {
  const name = i.name.trim();
  if (!name) throw new PlaceError("a measurement point needs a name");
  const parent = await parentOf(tx, i.orgId, i.parentId);
  if (!parent || (parent.category !== "place" && parent.category !== "equipment")) throw new PlaceError("a measurement point must be in a place or in equipment");
  const [row] = await tx
    .insert(assets)
    .values({
      organization_id: i.orgId,
      team_id: i.teamId ?? null,
      asset_name: name,
      asset_slug: await uniqueSlug(tx, i.orgId, name),
      asset_type: i.type?.trim().toLowerCase().replace(/\s+/g, "_") || null, // what is measured: water, energy, gas...
      category: "point",
      parent_asset_id: parent.id,
      asset_coords: (i.coords as never) ?? null,
    })
    .returning();
  return row!;
}

export const EQUIPMENT_VIA = ["inventory", "irrigation", "manufacturing", "testbench", "registry"] as const;
export type EquipmentVia = (typeof EQUIPMENT_VIA)[number];

export type EquipmentInput = {
  orgId: string;
  name: string;
  type?: string | null; // free text: hydrometer, water_tank, pump, vehicle, sprinkler, engine...
  parentId?: string | null; // where it stands: a place, a measurement point, or equipment it sits in
  teamId?: string | null;
  mobile?: boolean;
  coords?: unknown;
  slug?: string;
  via: EquipmentVia;
  createdBy?: string | null;
  note?: string | null;
};

export async function registerEquipment(tx: Tx, i: EquipmentInput) {
  const name = i.name.trim();
  if (!name) throw new PlaceError("equipment needs a name");
  const type = i.type?.trim().toLowerCase().replace(/\s+/g, "_") || null;
  if (type && (PLACE_KINDS as readonly string[]).includes(type)) throw new PlaceError(`"${type}" is a place: places are created in Smart Buildings`);
  const parent = await parentOf(tx, i.orgId, i.parentId);
  if (parent && parent.category === null) throw new PlaceError("where it stands isn't classified yet (place, point or equipment)");
  // who and why for the item and the placement history (triggers read them for this transaction)
  if (i.createdBy) await tx.execute(sqlSet("zc8.place_by", i.createdBy));
  await tx.execute(sqlSet("zc8.place_note", i.note ?? `registered via ${i.via}`));
  const [row] = await tx
    .insert(assets)
    .values({
      organization_id: i.orgId,
      team_id: i.teamId ?? null,
      asset_name: name,
      asset_slug: i.slug ?? (await uniqueSlug(tx, i.orgId, name)),
      asset_type: type,
      category: "equipment",
      mobile: i.mobile ?? false,
      parent_asset_id: parent?.id ?? null,
      asset_coords: (i.coords as never) ?? null,
    })
    .returning();
  return row!;
}

const sqlSet = (k: string, v: string) => sql`select set_config(${k}, ${v}, true)`;

// Postgres errors a registration can hit, as user-facing answers.
export function placeFailure(err: unknown): { status: number; error: string } | null {
  if (err instanceof PlaceError) return { status: err.status, error: err.message };
  const e = err as { cause?: { errno?: string; message?: string }; errno?: string; message?: string };
  const code = e?.cause?.errno ?? e?.errno;
  if (code === "23514") return { status: 400, error: e.cause?.message ?? e.message ?? "not allowed by the place rules" };
  if (code === "23503") return { status: 400, error: "team or parent isn't part of this organization" };
  if (code === "23505") return { status: 409, error: "something with this name/slug already exists" };
  return null;
}
