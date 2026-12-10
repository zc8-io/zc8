// Water Center API (DECISIONS.md D24) -- per org, needs the `water` app:
//   GET /api/orgs/:org/water/overview?assets=   dashboard in one object (optionally only some assets)
//   GET /api/orgs/:org/water/live                hydrometers, tanks, today (the web refreshes it every minute)
//   GET /api/orgs/:org/water/days?from=&to=      closed days (immutable: the web keeps them, lib/day-cache.ts)
//   GET /api/orgs/:org/water/assets              assets that have hydrometers/tanks (filter picker)
//   GET /api/orgs/:org/water/charts              Charts tab: devices + sensor types; /charts/data?items=d:s,...&from=&to=
//   GET /api/orgs/:org/water/settings
//   PUT /api/orgs/:org/water/settings            owners/admins: tariff, currency, default L/pulse,
//                                                per-meter L/pulse, per-tank geometry and limits (merged)
import { Elysia, t } from "elysia";
import { and, eq } from "drizzle-orm";
import { db } from "../db/client";
import { orgApps } from "../db/projects/schema";
import { isDenied, resolveAccess } from "../access/guard";
import { appView, isDeniedView } from "../access/app-view";
import { isDayKey } from "@zc8/types";
import { getWaterSettings, invalidateWaterCache, waterAssets, waterDays, waterLive, waterOverview, waterUnits } from "../water/overview";
import { chartCatalog, chartData, MAX_SPAN, parseItems } from "../data/device-charts";

// Charts tab: hydrometers and tanks (one device can be both).
const chartDevices = async (orgId: string, scope: Parameters<typeof waterUnits>[1]) => {
  const u = await waterUnits(orgId, scope);
  return [...u.meters, ...u.tanks].map((x) => ({ deviceId: x.deviceId, label: x.label }));
};

type Set = { status?: number | string };
// The caller's view (?team= = a team's grant, DECISIONS.md D43) -- see energy-center.ts.
async function access(request: Request, set: Set, orgSlug: string, team?: string) {
  const a = await resolveAccess(request, ["water"], { orgParam: "org" }, { org: orgSlug });
  if (isDenied(a)) {
    set.status = a.status;
    return { error: a.error } as const;
  }
  const view = await appView(a, "water", team);
  if (isDeniedView(view)) {
    set.status = view.status;
    return { error: view.error } as const;
  }
  return view;
}
const teamQuery = t.Optional(t.String({ maxLength: 80 }));
const assetList = (s?: string) => (s ? s.split(",").filter((x) => /^[0-9a-f-]{36}$/i.test(x)) : []);
const org = t.Object({ org: t.String() });

export const waterCenterRoutes = new Elysia()
  .get(
    "/api/orgs/:org/water/overview",
    async ({ request, set, params, query }) => {
      const ctx = await access(request, set, params.org, query.team);
      if ("error" in ctx) return ctx;
      return waterOverview(ctx, assetList(query.assets), ctx);
    },
    { params: org, query: t.Object({ assets: t.Optional(t.String({ maxLength: 4000 })), team: teamQuery }), detail: { summary: "Water Center dashboard", tags: ["water"] } },
  )
  .get(
    "/api/orgs/:org/water/live",
    async ({ request, set, params, query }) => {
      const ctx = await access(request, set, params.org, query.team);
      if ("error" in ctx) return ctx;
      return waterLive(ctx, assetList(query.assets), ctx);
    },
    { params: org, query: t.Object({ assets: t.Optional(t.String({ maxLength: 4000 })), team: teamQuery }), detail: { summary: "Water Center: hydrometers, tanks, today", tags: ["water"] } },
  )
  .get(
    "/api/orgs/:org/water/days",
    async ({ request, set, params, query }) => {
      const ctx = await access(request, set, params.org, query.team);
      if ("error" in ctx) return ctx;
      if (!isDayKey(query.from) || !isDayKey(query.to) || query.from > query.to) {
        set.status = 400;
        return { error: "from/to must be YYYY-MM-DD, from <= to" };
      }
      return waterDays(ctx, assetList(query.assets), ctx, query.from, query.to);
    },
    {
      params: org,
      query: t.Object({ from: t.String({ maxLength: 10 }), to: t.String({ maxLength: 10 }), assets: t.Optional(t.String({ maxLength: 4000 })), team: teamQuery }),
      detail: { summary: "Water Center: closed days (m³, per sector, per meter)", tags: ["water"] },
    },
  )
  .get(
    "/api/orgs/:org/water/assets",
    async ({ request, set, params, query }) => {
      const ctx = await access(request, set, params.org, query.team);
      if ("error" in ctx) return ctx;
      return waterAssets(ctx.orgId, ctx);
    },
    { params: org, query: t.Object({ team: teamQuery }), detail: { summary: "Assets with hydrometers or tanks", tags: ["water"] } },
  )
  .get(
    "/api/orgs/:org/water/charts",
    async ({ request, set, params, query }) => {
      const ctx = await access(request, set, params.org, query.team);
      if ("error" in ctx) return ctx;
      return chartCatalog(ctx.orgId, await chartDevices(ctx.orgId, ctx));
    },
    { params: t.Object({ org: t.String() }), query: t.Object({ team: teamQuery }), detail: { summary: "Water Center charts: devices and their sensor types", tags: ["water"] } },
  )
  .get(
    "/api/orgs/:org/water/charts/data",
    async ({ request, set, params, query }) => {
      const ctx = await access(request, set, params.org, query.team);
      if ("error" in ctx) return ctx;
      const from = Number(query.from);
      const to = Number(query.to);
      if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from || to - from > MAX_SPAN) {
        set.status = 400;
        return { error: "from/to: epoch ms, from < to, at most 35 days" };
      }
      const allowed = new Set((await chartDevices(ctx.orgId, ctx)).map((d) => d.deviceId));
      return chartData(ctx.orgSlug, allowed, parseItems(query.items), from, to, Math.min(2000, Math.max(50, Number(query.points) || 600)));
    },
    {
      params: t.Object({ org: t.String() }),
      query: t.Object({ from: t.String({ maxLength: 16 }), to: t.String({ maxLength: 16 }), items: t.String({ maxLength: 4200 }), points: t.Optional(t.String({ maxLength: 5 })), team: teamQuery }),
      detail: { summary: "Water Center charts: bucketed avg/min/max of (device:sensor_type) pairs", tags: ["water"] },
    },
  )
  .get(
    "/api/orgs/:org/water/settings",
    async ({ request, set, params }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      return getWaterSettings(ctx.orgId);
    },
    { params: org, detail: { summary: "Water Center settings", tags: ["water"] } },
  )
  .put(
    "/api/orgs/:org/water/settings",
    async ({ request, set, params, body }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      if (!ctx.can("settings")) {
        set.status = 403;
        return { error: "only organization owners/admins and teams that manage this app can change these settings" };
      }
      const cur = await getWaterSettings(ctx.orgId);
      const next = {
        ...cur,
        ...body,
        meters: { ...cur.meters, ...(body.meters ?? {}) },
        tanks: { ...cur.tanks, ...(body.tanks ?? {}) },
      };
      await db.update(orgApps).set({ config: next }).where(and(eq(orgApps.organizationId, ctx.orgId), eq(orgApps.appSlug, "water")));
      invalidateWaterCache(ctx.orgId);
      return next;
    },
    {
      params: org,
      body: t.Object({
        tariffM3: t.Optional(t.Union([t.Number({ minimum: 0 }), t.Null()])),
        currency: t.Optional(t.String({ minLength: 3, maxLength: 3 })),
        defaultLitersPerPulse: t.Optional(t.Number({ exclusiveMinimum: 0 })),
        meters: t.Optional(t.Record(t.String({ format: "uuid" }), t.Object({ litersPerPulse: t.Optional(t.Number({ exclusiveMinimum: 0 })) }))),
        tanks: t.Optional(
          t.Record(
            t.String({ format: "uuid" }),
            t.Object({
              maxLevelM: t.Optional(t.Number({ exclusiveMinimum: 0 })),
              capacityM3: t.Optional(t.Number({ exclusiveMinimum: 0 })),
              lowPct: t.Optional(t.Number({ minimum: 0, maximum: 100 })),
              highPct: t.Optional(t.Number({ minimum: 0, maximum: 100 })),
            }),
          ),
        ),
        charts: t.Optional(
          t.Array(
            t.Object({
              id: t.String({ maxLength: 40 }),
              title: t.Optional(t.String({ maxLength: 120 })),
              items: t.Array(t.Object({ d: t.String({ format: "uuid" }), s: t.String({ pattern: "^[a-z0-9_]{1,64}$" }) }), { maxItems: 40 }),
            }),
            { maxItems: 400 },
          ),
        ),
      }),
      detail: { summary: "Update Water Center settings", tags: ["water"] },
    },
  );
