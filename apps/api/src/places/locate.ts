// D93/D94: where something is -- never typed in, always followed: device -> what it is installed on (a place, a
// measurement point or equipment, D86) -> where that stands (placements) -> the place tree (ancestors). Mobile equipment
// (a vehicle) is where the GPS of a device installed on it says (latest latitude/longitude), and `area` is the outlined
// place (site / building / outdoor area, D94) that position falls in. Callers have already checked the org.
import { and, eq, inArray, isNotNull } from "drizzle-orm";
import { db } from "../db/client";
import { assets, devices, type GeoPolygon } from "../db/schema";
import { lastStatesOf } from "../live/last";

export type PathStep = { id: string; name: string; kind: string | null; category: string | null };
export type Location = {
  asset: PathStep | null; // what it is installed on / the asset itself
  place: PathStep | null; // the nearest place (itself when it is one)
  path: PathStep[]; // root first, down to the asset
  gps: { lat: number; lon: number; t: number; device: string } | null;
  area: PathStep | null; // mobile: the smallest outlined place the GPS position is inside
};

// Ray casting on a [lng, lat] ring; fine at campus scale (no pole or antimeridian crossings).
export function inRing(lon: number, lat: number, ring: [number, number][]) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i]!, [xj, yj] = ring[j]!;
    if (yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
const ringSize = (r: [number, number][]) => {
  let s = 0;
  for (let i = 0, j = r.length - 1; i < r.length; j = i++) s += (r[j]![0] + r[i]![0]) * (r[j]![1] - r[i]![1]);
  return Math.abs(s / 2);
};

async function areaAt(orgId: string, lon: number, lat: number): Promise<PathStep | null> {
  const rows = await db
    .select({ id: assets.id, asset_name: assets.asset_name, asset_type: assets.asset_type, category: assets.category, boundary: assets.boundary })
    .from(assets)
    .where(and(eq(assets.organization_id, orgId), isNotNull(assets.boundary)));
  const hits = rows.filter((r) => inRing(lon, lat, (r.boundary as GeoPolygon).coordinates[0]!));
  hits.sort((a, b) => ringSize((a.boundary as GeoPolygon).coordinates[0]!) - ringSize((b.boundary as GeoPolygon).coordinates[0]!));
  return hits[0] ? step(hits[0]) : null;
}

const step = (a: { id: string; asset_name: string; asset_type: string | null; category: string | null }): PathStep => ({ id: a.id, name: a.asset_name, kind: a.asset_type, category: a.category });

export async function locateAsset(orgId: string, orgSlug: string, assetId: string): Promise<Location | null> {
  const [a] = await db
    .select({ id: assets.id, asset_name: assets.asset_name, asset_type: assets.asset_type, category: assets.category, ancestors: assets.ancestors, mobile: assets.mobile })
    .from(assets)
    .where(and(eq(assets.organization_id, orgId), eq(assets.id, assetId)));
  if (!a) return null;
  const up = a.ancestors.length
    ? await db.select({ id: assets.id, asset_name: assets.asset_name, asset_type: assets.asset_type, category: assets.category }).from(assets).where(inArray(assets.id, a.ancestors))
    : [];
  const byId = new Map(up.map((x) => [x.id, x]));
  const path = [...a.ancestors.map((id) => byId.get(id)).filter((x): x is NonNullable<typeof x> => !!x).map(step), step(a)];
  const place = [...path].reverse().find((s) => s.category === "place") ?? null;
  let gps: Location["gps"] = null;
  if (a.mobile) {
    const trackers = (await db.select({ id: devices.id }).from(devices).where(and(eq(devices.organization_id, orgId), eq(devices.asset_id, a.id)))).map((d) => d.id);
    const last = trackers.length ? await lastStatesOf(orgSlug, trackers) : null;
    for (const [device, st] of last ?? []) {
      const lat = st.values.get("latitude"), lon = st.values.get("longitude");
      if (lat && lon && (!gps || lat.t > gps.t)) gps = { lat: lat.v, lon: lon.v, t: lat.t, device };
    }
  }
  return { asset: step(a), place, path, gps, area: gps ? await areaAt(orgId, gps.lon, gps.lat) : null };
}

export async function locateDevice(orgId: string, orgSlug: string, deviceId: string): Promise<Location | null> {
  const [d] = await db.select({ assetId: devices.asset_id }).from(devices).where(and(eq(devices.organization_id, orgId), eq(devices.id, deviceId)));
  if (!d) return null;
  if (!d.assetId) return { asset: null, place: null, path: [], gps: null, area: null };
  return locateAsset(orgId, orgSlug, d.assetId);
}
