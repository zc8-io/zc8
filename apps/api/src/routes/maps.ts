// The map UI's data routes -- ported from the earlier standalone web app's Next.js route handlers (same
// paths, same 404/502 behavior, same CSV filename/headers), now per tenant (DECISIONS.md D15):
// assets come from the registry for the caller's org (src/maps/registry-assets.ts), not the static
// IMT-only @zc8/assets list, and their series from that org's timeseries.
//
//   GET /maps/assets              { assets, locations } for the active org's map
//   GET /maps/data/:assetId       the asset's series (last QUERY.intervalMinutes)
//   GET /maps/export/:assetId     last 30 days as CSV
//
// Access: the "maps" app in the session's active org (src/access/guard.ts). No longer pinned to
// LEGACY_DATA_ORG -- every org's map shows only its own assets, and the timeseries reads are
// tenant-filtered.
import { Elysia, t } from "elysia";
import { appView, isDeniedView } from "../access/app-view";
import { isDenied, resolveAccess } from "../access/guard";
import { fetchAssetExportCsv, fetchAssetTimeseries } from "../maps/iotApi";
import { getMapAsset, listMapAssets } from "../maps/registry-assets";

const DIACRITICS = /[̀-ͯ]/g;

// The caller's view of the maps app (src/access/app-view.ts, D43): the org's assets minus devices
// restricted to other teams, or with ?team= that team's grant. A service token has no org: maps is
// a per-user view.
async function mapsOrg(request: Request, set: { status?: number | string }, team?: string) {
  const access = await resolveAccess(request, ["maps"]);
  if (isDenied(access)) {
    set.status = access.status;
    return { error: access.error } as const;
  }
  if (access.kind !== "user") {
    set.status = 400;
    return { error: "maps is per user/org; use the timeseries API with a service token" } as const;
  }
  const view = await appView(access, "maps", team);
  if (isDeniedView(view)) {
    set.status = view.status;
    return { error: view.error } as const;
  }
  return view;
}

export const maps = new Elysia()
  .get(
    "/maps/assets",
    async ({ request, query, set }) => {
      const org = await mapsOrg(request, set, query.team);
      if ("error" in org) return org;
      return listMapAssets(org.orgId, org);
    },
    { query: t.Object({ team: t.Optional(t.String()) }), detail: { summary: "The active org's map assets (registry), or one team's view", tags: ["maps"] } },
  )
  .get(
    "/maps/data/:assetId",
    async ({ request, params, set }) => {
      const org = await mapsOrg(request, set);
      if ("error" in org) return org;
      const asset = await getMapAsset(org.orgId, params.assetId, org);
      if (!asset) {
        set.status = 404;
        return { error: "Unknown asset" };
      }
      try {
        return await fetchAssetTimeseries(asset, org.orgSlug);
      } catch (err) {
        console.error(`[timeseries] ${asset.name}:`, err);
        set.status = 502;
        return { error: "Failed to query the IoT API" };
      }
    },
    {
      params: t.Object({ assetId: t.String() }),
      detail: { summary: "Asset timeseries for the map dashboard", tags: ["maps"] },
    },
  )
  .get(
    "/maps/export/:assetId",
    async ({ request, params, set }) => {
      const org = await mapsOrg(request, set);
      if ("error" in org) return org;
      const asset = await getMapAsset(org.orgId, params.assetId, org);
      if (!asset) {
        set.status = 404;
        return { error: "Unknown asset" };
      }
      try {
        const csv = await fetchAssetExportCsv(asset, org.orgSlug);
        const slug = asset.name.normalize("NFD").replace(DIACRITICS, "").replace(/[^a-zA-Z0-9]+/g, "-");
        const date = new Date().toISOString().slice(0, 10);
        return new Response(csv, {
          headers: {
            "Content-Type": "text/csv; charset=utf-8",
            "Content-Disposition": `attachment; filename="${slug}-${date}.csv"`,
          },
        });
      } catch (err) {
        console.error(`[export] ${asset.name}:`, err);
        set.status = 502;
        return { error: "Failed to export CSV" };
      }
    },
    {
      params: t.Object({ assetId: t.String() }),
      detail: { summary: "Asset last-30-days CSV export", tags: ["maps"] },
    },
  );
