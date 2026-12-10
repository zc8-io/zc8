// The maps app's asset list from the registry (DECISIONS.md D15) instead of the static IMT-only
// @zc8/assets package: an org's assets that have at least one sensor (a sensor counts for
// its *effective* asset, sensors.asset_id ?? devices.asset_id), each with its sensors, the device
// that reports for it, and its map position (assets.asset_coords + map_icon). Same Asset shape the
// web map already renders.
import { sql } from "drizzle-orm";
import type { Asset, AssetLocation } from "@zc8/assets/types";
import { db } from "../db/client";
import type { DeviceScope } from "../access/app-view";

type Row = {
  asset_id: string;
  asset_name: string;
  coords: { latitude?: number; longitude?: number } | null;
  map_icon: string | null;
  device_id: string;
  dev_eui: string | null;
  team_id: string | null;
  visibility: string;
  sensor_id: string;
  sensor_type: string;
};

// scope: what the caller's view of the maps app shows (src/access/app-view.ts, D43) -- devices
// restricted to other teams never reach the map; a team's view keeps its grant's devices.
async function rows(orgId: string, assetId?: string, scope?: DeviceScope | null): Promise<Row[]> {
  const res = (await db.execute(sql`
    select a.id as asset_id, a.asset_name, a.asset_coords as coords, a.map_icon,
           d.id as device_id, d.dev_eui, d.team_id, d.visibility, s.id as sensor_id, s.sensor_type
    from public.sensors s
    join public.devices d on d.id = s.device_id
    join public.assets a on a.id = coalesce(s.asset_id, d.asset_id)
    where a.organization_id = ${orgId} and s.allow and d.allow
      ${assetId ? sql`and a.id = ${assetId}` : sql``}
    order by a.asset_name, s.sensor_type`)) as unknown as Row[];
  if (!scope) return res;
  const parents = new Map(
    ((await db.execute(sql`select id, parent_asset_id from public.assets where organization_id = ${orgId}`)) as unknown as { id: string; parent_asset_id: string | null }[]).map((a) => [a.id, a.parent_asset_id]),
  );
  const chain = (id: string) => {
    const out: string[] = [];
    for (let cur: string | null | undefined = id, i = 0; cur && i < 12; cur = parents.get(cur), i++) out.push(cur);
    return out;
  };
  return res.filter((r) => scope.sees({ id: r.device_id, team_id: r.team_id, visibility: r.visibility }, chain(r.asset_id)));
}

function build(list: Row[]): { assets: Asset[]; locations: Record<string, AssetLocation> } {
  const byId = new Map<string, Asset>();
  const locations: Record<string, AssetLocation> = {};
  for (const r of list) {
    let a = byId.get(r.asset_id);
    if (!a) {
      a = { id: r.asset_id, name: r.asset_name, deviceId: r.device_id, devEui: r.dev_eui ?? undefined, sensors: [] };
      byId.set(r.asset_id, a);
      const c = typeof r.coords === "string" ? JSON.parse(r.coords) : r.coords;
      if (c && typeof c.latitude === "number" && typeof c.longitude === "number") {
        locations[r.asset_id] = { lat: c.latitude, lng: c.longitude, ...(r.map_icon ? { icon: r.map_icon } : {}) };
      }
    }
    a.sensors.push({ id: r.sensor_id, type: r.sensor_type });
  }
  return { assets: [...byId.values()], locations };
}

export async function listMapAssets(orgId: string, scope: DeviceScope | null = null) {
  return build(await rows(orgId, undefined, scope));
}

export async function getMapAsset(orgId: string, assetId: string, scope: DeviceScope | null = null): Promise<Asset | undefined> {
  if (!/^[0-9a-f-]{36}$/i.test(assetId)) return undefined;
  return build(await rows(orgId, assetId, scope)).assets[0];
}
