// Energy Center API (DECISIONS.md D23) -- per org, needs the `energy` app:
//   GET /api/orgs/:org/energy/overview           the whole dashboard in one object (displays; src/energy/overview.ts)
//   GET /api/orgs/:org/energy/live               now/today/quality/alerts (the web refreshes it every minute)
//   GET /api/orgs/:org/energy/days?from=&to=     closed days (immutable: the web keeps them, lib/day-cache.ts)
//   GET /api/orgs/:org/energy/months             the 5 closed months before this one (cost history)
//   GET /api/orgs/:org/energy/series?from=&to=  total kW over a window at a zoom-fitting resolution (D47)
//   GET /api/orgs/:org/energy/quality?meter=     one meter's latest per-phase values + last 24 h of
//                                                phase voltages/currents (all meters when omitted)
//   GET /api/orgs/:org/energy/charts             Charts tab: devices + sensor types; /charts/data?items=d:s,...&from=&to=
//   GET /api/orgs/:org/energy/settings
//   PUT /api/orgs/:org/energy/settings           owners/admins + manager teams (D43): contracted demand, tariff, currency, PF target
import { Elysia, t } from "elysia";
import { and, eq } from "drizzle-orm";
import { db } from "../db/client";
import { orgApps } from "../db/projects/schema";
import { isDenied, resolveAccess } from "../access/guard";
import { appView, isDeniedView } from "../access/app-view";
import { readSeries } from "../data/series";
import { chartCatalog, chartData, MAX_SPAN, parseItems } from "../data/device-charts";
import { isDayKey } from "@zc8/types";
import { energyDays, energyLive, energyMonths, energyOverview, energySeries, getSettings, invalidateEnergyCache, latestValues, listMeters, meterAssets, qualityTable, QUALITY_ROWS } from "../energy/overview";

type Set = { status?: number | string };

// The caller's view of the app (src/access/app-view.ts, DECISIONS.md D43): the org's meters
// (minus devices restricted to other teams), or with ?team= that team's grant scope.
async function access(request: Request, set: Set, orgSlug: string, team?: string) {
  const a = await resolveAccess(request, ["energy"], { orgParam: "org" }, { org: orgSlug });
  if (isDenied(a)) {
    set.status = a.status;
    return { error: a.error } as const;
  }
  const view = await appView(a, "energy", team);
  if (isDeniedView(view)) {
    set.status = view.status;
    return { error: view.error } as const;
  }
  return view;
}
const teamQuery = t.Optional(t.String({ maxLength: 80 }));

const assetList = (s?: string) => (s ? s.split(",").filter((x) => /^[0-9a-f-]{36}$/i.test(x)) : []);

const PHASE_TYPES = ["voltage_u1", "voltage_u2", "voltage_u3", "current_i1", "current_i2", "current_i3"];

export const energyCenterRoutes = new Elysia()
  .get(
    "/api/orgs/:org/energy/overview",
    async ({ request, set, params, query }) => {
      const ctx = await access(request, set, params.org, query.team);
      if ("error" in ctx) return ctx;
      return energyOverview(ctx, assetList(query.assets), ctx);
    },
    { params: t.Object({ org: t.String() }), query: t.Object({ assets: t.Optional(t.String({ maxLength: 4000 })), team: teamQuery }), detail: { summary: "Energy Center dashboard (optionally for some assets)", tags: ["energy"] } },
  )
  .get(
    "/api/orgs/:org/energy/live",
    async ({ request, set, params, query }) => {
      const ctx = await access(request, set, params.org, query.team);
      if ("error" in ctx) return ctx;
      return energyLive(ctx, assetList(query.assets), ctx);
    },
    { params: t.Object({ org: t.String() }), query: t.Object({ assets: t.Optional(t.String({ maxLength: 4000 })), team: teamQuery }), detail: { summary: "Energy Center: now, today, quality, alerts", tags: ["energy"] } },
  )
  .get(
    "/api/orgs/:org/energy/days",
    async ({ request, set, params, query }) => {
      const ctx = await access(request, set, params.org, query.team);
      if ("error" in ctx) return ctx;
      if (!isDayKey(query.from) || !isDayKey(query.to) || query.from > query.to) {
        set.status = 400;
        return { error: "from/to must be YYYY-MM-DD, from <= to" };
      }
      return energyDays(ctx, assetList(query.assets), ctx, query.from, query.to);
    },
    {
      params: t.Object({ org: t.String() }),
      query: t.Object({ from: t.String({ maxLength: 10 }), to: t.String({ maxLength: 10 }), assets: t.Optional(t.String({ maxLength: 4000 })), team: teamQuery }),
      detail: { summary: "Energy Center: closed days (kWh, peak demand, kWh per sector)", tags: ["energy"] },
    },
  )
  .get(
    "/api/orgs/:org/energy/series",
    async ({ request, set, params, query }) => {
      const ctx = await access(request, set, params.org, query.team);
      if ("error" in ctx) return ctx;
      const from = Number(query.from);
      const to = Number(query.to);
      if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from || to - from > 35 * 86_400_000) {
        set.status = 400;
        return { error: "from/to: epoch ms, from < to, at most 35 days" };
      }
      return energySeries(ctx, assetList(query.assets), ctx, from, to, Math.min(2000, Math.max(50, Number(query.points) || 600)));
    },
    {
      params: t.Object({ org: t.String() }),
      query: t.Object({ from: t.String({ maxLength: 16 }), to: t.String({ maxLength: 16 }), points: t.Optional(t.String({ maxLength: 5 })), assets: t.Optional(t.String({ maxLength: 4000 })), team: teamQuery }),
      detail: { summary: "Energy Center: total active power (kW) over a window, bucketed to ~points (charts re-ask on zoom)", tags: ["energy"] },
    },
  )
  .get(
    "/api/orgs/:org/energy/months",
    async ({ request, set, params, query }) => {
      const ctx = await access(request, set, params.org, query.team);
      if ("error" in ctx) return ctx;
      return energyMonths(ctx, assetList(query.assets), ctx);
    },
    { params: t.Object({ org: t.String() }), query: t.Object({ assets: t.Optional(t.String({ maxLength: 4000 })), team: teamQuery }), detail: { summary: "Energy Center: closed months (kWh)", tags: ["energy"] } },
  )
  .get(
    "/api/orgs/:org/energy/assets",
    async ({ request, set, params, query }) => {
      const ctx = await access(request, set, params.org, query.team);
      if ("error" in ctx) return ctx;
      return meterAssets(ctx.orgId, ctx);
    },
    { params: t.Object({ org: t.String() }), query: t.Object({ team: teamQuery }), detail: { summary: "Assets that have meters (dashboard asset picker)", tags: ["energy"] } },
  )
  .get(
    "/api/orgs/:org/energy/quality",
    async ({ request, set, params, query }) => {
      const ctx = await access(request, set, params.org, query.team);
      if ("error" in ctx) return ctx;
      const meters = await listMeters(ctx.orgId, ctx);
      const ids = query.meter ? meters.filter((m) => m.deviceId === query.meter).map((m) => m.deviceId) : meters.map((m) => m.deviceId);
      if (query.meter && !ids.length) {
        set.status = 404;
        return { error: "meter not found" };
      }
      const now = new Date();
      const types = [...new Set(QUALITY_ROWS.flatMap((r) => r.slice(1, 5)).filter((x): x is string => typeof x === "string" && x.length > 0))];
      const [latest, history] = await Promise.all([
        latestValues(ctx.orgSlug, ids, types, now),
        query.meter ? readSeries(ctx.orgSlug, { deviceId: ids, sensorType: PHASE_TYPES }, new Date(now.getTime() - 24 * 3_600_000), now, 50_000).catch(() => []) : [],
      ]);
      return {
        rows: qualityTable(latest, ids),
        history: history.map((s) => ({ sensorType: s.sensorType, points: s.points })),
      };
    },
    { params: t.Object({ org: t.String() }), query: t.Object({ meter: t.Optional(t.String({ format: "uuid" })), team: teamQuery }), detail: { summary: "Power quality", tags: ["energy"] } },
  )
  .get(
    "/api/orgs/:org/energy/charts",
    async ({ request, set, params, query }) => {
      const ctx = await access(request, set, params.org, query.team);
      if ("error" in ctx) return ctx;
      return chartCatalog(ctx.orgId, await listMeters(ctx.orgId, ctx));
    },
    { params: t.Object({ org: t.String() }), query: t.Object({ team: teamQuery }), detail: { summary: "Energy Center charts: devices and their sensor types", tags: ["energy"] } },
  )
  .get(
    "/api/orgs/:org/energy/charts/data",
    async ({ request, set, params, query }) => {
      const ctx = await access(request, set, params.org, query.team);
      if ("error" in ctx) return ctx;
      const from = Number(query.from);
      const to = Number(query.to);
      if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from || to - from > MAX_SPAN) {
        set.status = 400;
        return { error: "from/to: epoch ms, from < to, at most 35 days" };
      }
      const allowed = new Set((await listMeters(ctx.orgId, ctx)).map((d) => d.deviceId));
      return chartData(ctx.orgSlug, allowed, parseItems(query.items), from, to, Math.min(2000, Math.max(50, Number(query.points) || 600)));
    },
    {
      params: t.Object({ org: t.String() }),
      query: t.Object({ from: t.String({ maxLength: 16 }), to: t.String({ maxLength: 16 }), items: t.String({ maxLength: 4200 }), points: t.Optional(t.String({ maxLength: 5 })), team: teamQuery }),
      detail: { summary: "Energy Center charts: bucketed avg/min/max of (device:sensor_type) pairs", tags: ["energy"] },
    },
  )
  .get(
    "/api/orgs/:org/energy/settings",
    async ({ request, set, params }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      return getSettings(ctx.orgId);
    },
    { params: t.Object({ org: t.String() }), detail: { summary: "Energy Center settings", tags: ["energy"] } },
  )
  .put(
    "/api/orgs/:org/energy/settings",
    async ({ request, set, params, body }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      if (!ctx.can("settings")) {
        set.status = 403;
        return { error: "only organization owners/admins and teams that manage this app can change these settings" };
      }
      const next = { ...(await getSettings(ctx.orgId)), ...body };
      await db.update(orgApps).set({ config: next }).where(and(eq(orgApps.organizationId, ctx.orgId), eq(orgApps.appSlug, "energy")));
      invalidateEnergyCache(ctx.orgId);
      return next;
    },
    {
      params: t.Object({ org: t.String() }),
      body: t.Object({
        contractedDemandKw: t.Optional(t.Union([t.Number({ exclusiveMinimum: 0 }), t.Null()])),
        tariff: t.Optional(t.Union([t.Number({ minimum: 0 }), t.Null()])),
        currency: t.Optional(t.String({ minLength: 3, maxLength: 3 })),
        pfTarget: t.Optional(t.Number({ minimum: 0.5, maximum: 1 })),
        layout: t.Optional(
          t.Array(
            t.Object({
              id: t.String({ maxLength: 40 }),
              widget: t.String({ maxLength: 40 }),
              span: t.Integer({ minimum: 3, maximum: 12 }),
              spans: t.Optional(t.Object({ lg: t.Optional(t.Integer({ minimum: 3, maximum: 12 })), "2xl": t.Optional(t.Integer({ minimum: 2, maximum: 12 })) })),
              assets: t.Optional(t.Array(t.String({ format: "uuid" }), { maxItems: 200 })),
            }),
            { maxItems: 40 },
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
      detail: { summary: "Update Energy Center settings", tags: ["energy"] },
    },
  );

