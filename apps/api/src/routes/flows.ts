// Flow map API (DECISIONS.md D25) -- per org, needs the `flows` app. A design is a set of nodes
// (buildings/blocks, usually registry assets placed by their coordinates) and directed edges on a
// water or an energy layer; an edge may be bound to the meter that measures it, and then shows its
// live value: energy = that meter's total active power (kW), water = its hydrometer's flow over the
// last hour (m³/h, from the counter and the meter's liters per pulse).
//   GET /api/orgs/:org/flows            design + assets with coordinates + bindable meters
//   PUT /api/orgs/:org/flows            owners/admins: save the design
//   GET /api/orgs/:org/flows/values     live value per bound edge
import { Elysia, t } from "elysia";
import { and, eq } from "drizzle-orm";
import { db } from "../db/client";
import { orgApps } from "../db/projects/schema";
import { assets } from "../db/schema";
import { isDenied, resolveAccess } from "../access/guard";
import { latestValues, listMeters } from "../energy/overview";
import { getWaterSettings, waterUnits } from "../water/overview";
import { readSensors } from "../data/series";
import { usage } from "../reports/templates/meter-bill";

type Set = { status?: number | string };
async function access(request: Request, set: Set, orgSlug: string) {
  const a = await resolveAccess(request, ["flows"], { orgParam: "org" }, { org: orgSlug });
  if (isDenied(a)) {
    set.status = a.status;
    return { error: a.error } as const;
  }
  if (a.kind !== "user") {
    set.status = 400;
    return { error: "flows are per user/org" } as const;
  }
  return { orgId: a.orgId, orgSlug: a.orgSlug, role: a.role };
}

const nodeSchema = t.Object({
  id: t.String({ maxLength: 40 }),
  label: t.String({ maxLength: 80 }),
  assetId: t.Optional(t.Union([t.String({ format: "uuid" }), t.Null()])),
  kind: t.Union([t.Literal("building"), t.Literal("source"), t.Literal("tank"), t.Literal("substation")]),
  lat: t.Number({ minimum: -90, maximum: 90 }),
  lng: t.Number({ minimum: -180, maximum: 180 }),
});
const edgeSchema = t.Object({
  id: t.String({ maxLength: 40 }),
  from: t.String({ maxLength: 40 }),
  to: t.String({ maxLength: 40 }),
  layer: t.Union([t.Literal("water"), t.Literal("energy")]),
  meterDeviceId: t.Optional(t.Union([t.String({ format: "uuid" }), t.Null()])),
  label: t.Optional(t.String({ maxLength: 80 })),
});
const designSchema = t.Object({ nodes: t.Array(nodeSchema, { maxItems: 300 }), edges: t.Array(edgeSchema, { maxItems: 600 }) });
type Design = typeof designSchema.static;

async function getDesign(orgId: string): Promise<Design> {
  const [row] = await db.select({ config: orgApps.config }).from(orgApps).where(and(eq(orgApps.organizationId, orgId), eq(orgApps.appSlug, "flows")));
  const c = (row?.config ?? {}) as Partial<Design>;
  return { nodes: c.nodes ?? [], edges: c.edges ?? [] };
}

export const flowRoutes = new Elysia()
  .get(
    "/api/orgs/:org/flows",
    async ({ request, set, params }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      const [design, aRows, energy, water] = await Promise.all([
        getDesign(ctx.orgId),
        db.select({ id: assets.id, name: assets.asset_name, coords: assets.asset_coords }).from(assets).where(eq(assets.organization_id, ctx.orgId)),
        listMeters(ctx.orgId),
        waterUnits(ctx.orgId),
      ]);
      const located = aRows
        .map((a) => ({ id: a.id, name: a.name, c: a.coords as { latitude?: number; longitude?: number } | null }))
        .filter((a) => typeof a.c?.latitude === "number" && typeof a.c?.longitude === "number")
        .map((a) => ({ id: a.id, name: a.name, lat: a.c!.latitude!, lng: a.c!.longitude! }))
        .sort((a, b) => a.name.localeCompare(b.name));
      return {
        design,
        canEdit: ctx.role === "owner" || ctx.role === "admin",
        assets: located,
        meters: {
          energy: energy.filter((m) => m.power).map((m) => ({ deviceId: m.deviceId, label: m.label })),
          water: water.meters.map((m) => ({ deviceId: m.deviceId, label: m.label })),
        },
      };
    },
    { params: t.Object({ org: t.String() }), detail: { summary: "Flow map design", tags: ["flows"] } },
  )
  .put(
    "/api/orgs/:org/flows",
    async ({ request, set, params, body }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      if (ctx.role !== "owner" && ctx.role !== "admin") {
        set.status = 403;
        return { error: "only organization owners and admins can edit the flow map" };
      }
      const ids = new Set(body.nodes.map((n) => n.id));
      const bad = body.edges.find((e) => !ids.has(e.from) || !ids.has(e.to) || e.from === e.to);
      if (bad) {
        set.status = 400;
        return { error: `edge ${bad.id} must connect two different existing nodes` };
      }
      await db.update(orgApps).set({ config: body }).where(and(eq(orgApps.organizationId, ctx.orgId), eq(orgApps.appSlug, "flows")));
      return body;
    },
    { params: t.Object({ org: t.String() }), body: designSchema, detail: { summary: "Save the flow map design", tags: ["flows"] } },
  )
  .get(
    "/api/orgs/:org/flows/values",
    async ({ request, set, params }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      const design = await getDesign(ctx.orgId);
      const now = new Date();
      const energyIds = [...new Set(design.edges.filter((e) => e.layer === "energy" && e.meterDeviceId).map((e) => e.meterDeviceId!))];
      const waterIds = new Set(design.edges.filter((e) => e.layer === "water" && e.meterDeviceId).map((e) => e.meterDeviceId!));
      const [latest, water, settings] = await Promise.all([latestValues(ctx.orgSlug, energyIds, ["power_p_total"], now), waterUnits(ctx.orgId), getWaterSettings(ctx.orgId)]);
      const wm = water.meters.filter((m) => waterIds.has(m.deviceId));
      const pulses = await readSensors(ctx.orgSlug, wm.map((m) => ({ sensorId: m.sensorId, deviceId: m.deviceId, sensorType: "pulse_count" })), new Date(now.getTime() - 2 * 3_600_000), now);
      const flow = new Map<string, { v: number; t: number }>();
      for (const m of wm) {
        const lpp = settings.meters[m.deviceId]?.litersPerPulse ?? settings.defaultLitersPerPulse;
        const pts = (pulses.get(m.sensorId) ?? []).filter((p) => p.t >= now.getTime() - 3_600_000);
        if (pts.length >= 2) {
          const hours = (pts.at(-1)!.t - pts[0]!.t) / 3_600_000 || 1;
          flow.set(m.deviceId, { v: (usage(pts).total * lpp) / 1000 / hours, t: pts.at(-1)!.t });
        }
      }
      const out: Record<string, { value: number; unit: string; at: string }> = {};
      for (const e of design.edges) {
        if (!e.meterDeviceId) continue;
        if (e.layer === "energy") {
          const p = latest.get(e.meterDeviceId)?.get("power_p_total");
          if (p && now.getTime() - p.t < 3_600_000) out[e.id] = { value: p.v / 1000, unit: "kW", at: new Date(p.t).toISOString() };
        } else {
          const f = flow.get(e.meterDeviceId);
          if (f) out[e.id] = { value: f.v, unit: "m³/h", at: new Date(f.t).toISOString() };
        }
      }
      return out;
    },
    { params: t.Object({ org: t.String() }), detail: { summary: "Live value per bound flow edge", tags: ["flows"] } },
  );
