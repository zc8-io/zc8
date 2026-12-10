// Platform admin API -- zc8 operators (user.role "admin", Better Auth admin plugin), not tenants.
//
//   GET  /api/platform/orgs            every tenant with plan + usage, and the plan catalog
//   POST /api/platform/orgs            create a tenant and invite its owner
//   PUT  /api/platform/orgs/:id/plan   change a tenant's plan
//   GET  /api/platform/catalog         device vendors / models / model sensor types (global)
//   POST /api/platform/catalog/vendors, POST /api/platform/catalog/models,
//   PUT|DELETE /api/platform/catalog/models/:code/sensors/:type   (type must be in sensor_types)
//   PATCH /api/platform/catalog/sensor-types/:code                 description (unit/kind/value type: record.Units)
//   PATCH /api/platform/catalog/models/:code                       { data_class } (D79)
//     Model codes are the decoder routing key (lowercase model_submodel, CLAUDE.md "Routing key
//     table") -- a model is only useful once packages/go-parse has a decoder for it.
//
// Creating an org goes through Better Auth (createOrganization, server-side with the operator as
// creator) so its hooks run (src/lib/auth.ts: free subscription + plan apps); the requested plan
// then replaces free, and the owner is invited by email as "owner". The operator stays a member
// until removed from the org's admin page -- Better Auth always makes the creator a member.
import { Elysia, t } from "elysia";
import { and, asc, count, desc, eq } from "drizzle-orm";
import { ownerDb as db } from "../db/client";
import { auth } from "../lib/auth";
import { member, organization } from "../db/auth/schema";
import { projects } from "../db/projects/schema";
import { deviceModelSensors, deviceModels, deviceVendors, devices, sensorTypes } from "../db/schema";
import { plans, subscription } from "../db/billing/schema";
import { CHARGED_METRICS } from "../billing/usage";
import { slugify } from "../lib/slug";
import { setOrgPlan as setPlan } from "../billing/limits";
import { DATA_CLASS_CODES } from "@zc8/types";
import { RESERVED_ORG_SLUGS } from "@zc8/types";
import { oneOf } from "../lib/one-of";

export async function requirePlatformAdmin(request: Request, set: { status?: number | string }) {
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) {
    set.status = 401;
    return { error: "sign in required" } as const;
  }
  if ((session.user as { role?: string }).role !== "admin") {
    set.status = 404;
    return { error: "not found" } as const;
  }
  return { session } as const;
}

// D91: a plan's monthly allowances and prices per charged metric (src/billing/usage.ts). Allowances in the metric's
// unit (bytes, minutes; a missing metric = unlimited); prices in BRL cents per GB (byte metrics) or per minute.
const usageMap = t.Optional(t.Union([t.Record(t.String(), t.Number({ minimum: 0 })), t.Null()]));

export const platformRoutes = new Elysia()
  .patch(
    "/api/platform/plans/:code",
    async ({ request, set, params, body }) => {
      const ctx = await requirePlatformAdmin(request, set);
      if ("error" in ctx) return ctx;
      const known = new Set<string>(CHARGED_METRICS);
      for (const m of [...Object.keys(body.usageAllowance ?? {}), ...Object.keys(body.usagePrices ?? {})])
        if (!known.has(m)) {
          set.status = 400;
          return { error: `unknown metric ${m} (${CHARGED_METRICS.join(", ")})` };
        }
      const patch: Partial<typeof plans.$inferInsert> = { updatedAt: new Date() };
      if (body.usageAllowance !== undefined) patch.usageAllowance = body.usageAllowance && Object.keys(body.usageAllowance).length ? body.usageAllowance : null;
      if (body.usagePrices !== undefined) patch.usagePrices = body.usagePrices && Object.keys(body.usagePrices).length ? body.usagePrices : null;
      const [row] = await db.update(plans).set(patch).where(eq(plans.code, params.code)).returning();
      if (!row) {
        set.status = 404;
        return { error: "no such plan" };
      }
      return { plan: row };
    },
    { params: t.Object({ code: t.String() }), body: t.Object({ usageAllowance: usageMap, usagePrices: usageMap }) },
  )
  .get(
    "/api/platform/orgs",
    async ({ request, set }) => {
      const ctx = await requirePlatformAdmin(request, set);
      if ("error" in ctx) return ctx;
      const [orgs, memberCounts, teamCounts, deviceCounts, subs, planRows] = await Promise.all([
        db.select().from(organization).orderBy(organization.createdAt),
        db.select({ orgId: member.organizationId, n: count() }).from(member).groupBy(member.organizationId),
        db.select({ orgId: projects.organizationId, n: count() }).from(projects).groupBy(projects.organizationId),
        db.select({ orgId: devices.organization_id, n: count() }).from(devices).groupBy(devices.organization_id),
        db.select().from(subscription).orderBy(desc(subscription.createdAt)),
        db.select().from(plans).where(eq(plans.isActive, true)),
      ]);
      const n = (rows: { orgId: string; n: number }[], id: string) => rows.find((r) => r.orgId === id)?.n ?? 0;
      return {
        plans: planRows,
        orgs: orgs.map((o) => {
          const sub = subs.find((s) => s.referenceId === o.id);
          return {
            id: o.id,
            slug: o.slug,
            name: o.name,
            createdAt: o.createdAt,
            plan: sub?.plan ?? null,
            status: sub?.status ?? null,
            members: n(memberCounts, o.id),
            teams: n(teamCounts, o.id),
            devices: n(deviceCounts, o.id),
          };
        }),
      };
    },
    { detail: { summary: "List tenants", tags: ["platform"] } },
  )
  .post(
    "/api/platform/orgs",
    async ({ request, set, body }) => {
      const ctx = await requirePlatformAdmin(request, set);
      if ("error" in ctx) return ctx;
      const slug = slugify(body.slug ?? body.name);
      if (RESERVED_ORG_SLUGS.has(slug)) {
        set.status = 400;
        return { error: `"${slug}" is reserved (it is a platform route) -- pick another slug` };
      }
      const [taken] = await db.select({ id: organization.id }).from(organization).where(eq(organization.slug, slug));
      if (taken) {
        set.status = 409;
        return { error: `slug "${slug}" is taken` };
      }
      const [plan] = await db.select().from(plans).where(eq(plans.code, body.plan));
      if (!plan) {
        set.status = 400;
        return { error: `unknown plan "${body.plan}"` };
      }
      const created = await auth.api.createOrganization({
        body: { name: body.name, slug, userId: ctx.session.user.id, keepCurrentActiveOrganization: true },
        headers: request.headers,
      });
      if (!created) throw new Error("createOrganization returned nothing");
      await setPlan(created.id, body.plan);
      if (body.ownerEmail) {
        await auth.api.createInvitation({
          body: { email: body.ownerEmail, role: "owner", organizationId: created.id },
          headers: request.headers,
        });
      }
      set.status = 201;
      return { id: created.id, slug };
    },
    {
      body: t.Object({
        name: t.String({ minLength: 2, maxLength: 120 }),
        slug: t.Optional(t.String()),
        plan: t.String(),
        ownerEmail: t.Optional(t.String({ format: "email" })),
      }),
      detail: { summary: "Create a tenant", tags: ["platform"] },
    },
  )
  .put(
    "/api/platform/orgs/:id/plan",
    async ({ request, set, params, body }) => {
      const ctx = await requirePlatformAdmin(request, set);
      if ("error" in ctx) return ctx;
      const [plan] = await db.select().from(plans).where(eq(plans.code, body.plan));
      if (!plan) {
        set.status = 400;
        return { error: `unknown plan "${body.plan}"` };
      }
      await setPlan(params.id, body.plan);
      return { ok: true };
    },
    {
      params: t.Object({ id: t.String() }),
      body: t.Object({ plan: t.String() }),
      detail: { summary: "Change a tenant's plan", tags: ["platform"] },
    },
  )
  .get(
    "/api/platform/catalog",
    async ({ request, set }) => {
      const ctx = await requirePlatformAdmin(request, set);
      if ("error" in ctx) return ctx;
      const [vendors, models, sensors, usage, vocabulary] = await Promise.all([
        db.select().from(deviceVendors).orderBy(asc(deviceVendors.name)),
        db.select().from(deviceModels).orderBy(asc(deviceModels.code)),
        db.select().from(deviceModelSensors).orderBy(asc(deviceModelSensors.sensor_type)),
        db.select({ code: devices.device_model, n: count() }).from(devices).groupBy(devices.device_model),
        db.select().from(sensorTypes).orderBy(asc(sensorTypes.code)),
      ]);
      return {
        vendors,
        // The decoder vocabulary (go-parse record.ST): the only valid sensor_type values.
        sensorTypes: vocabulary,
        models: models.map((m) => ({
          ...m,
          vendor: vendors.find((v) => v.id === m.vendor_id)?.code ?? "",
          devices: usage.find((u) => u.code === m.code)?.n ?? 0,
          // the unit is the sensor type's (D86), never the model's
          sensors: sensors.filter((x) => x.device_model_id === m.id).map(({ sensor_type, value_type, data_class }) => ({ sensor_type, unit: vocabulary.find((v) => v.code === sensor_type)?.unit ?? null, value_type, data_class })),
        })),
      };
    },
    { detail: { summary: "Device catalog", tags: ["platform"] } },
  )
  .post(
    "/api/platform/catalog/vendors",
    async ({ request, set, body }) => {
      const ctx = await requirePlatformAdmin(request, set);
      if ("error" in ctx) return ctx;
      const [row] = await db
        .insert(deviceVendors)
        .values({ code: slugify(body.code), name: body.name })
        .onConflictDoNothing()
        .returning();
      if (!row) {
        set.status = 409;
        return { error: "vendor code already exists" };
      }
      set.status = 201;
      return row;
    },
    { body: t.Object({ code: t.String({ minLength: 2 }), name: t.String({ minLength: 2 }) }), detail: { summary: "Add a vendor", tags: ["platform"] } },
  )
  .post(
    "/api/platform/catalog/models",
    async ({ request, set, body }) => {
      const ctx = await requirePlatformAdmin(request, set);
      if ("error" in ctx) return ctx;
      const [vendor] = await db.select().from(deviceVendors).where(eq(deviceVendors.code, body.vendor));
      if (!vendor) {
        set.status = 400;
        return { error: `unknown vendor "${body.vendor}"` };
      }
      const code = body.code.toLowerCase().replace(/[^a-z0-9_]/g, "");
      const [row] = await db
        .insert(deviceModels)
        .values({ vendor_id: vendor.id, code, name: body.name ?? code.toUpperCase(), device_type: body.device_type ?? "lorawan", kind: body.kind ?? "end_device", data_class: body.data_class ?? null })
        .onConflictDoNothing()
        .returning();
      if (!row) {
        set.status = 409;
        return { error: `model "${code}" already exists` };
      }
      set.status = 201;
      return row;
    },
    {
      body: t.Object({
        vendor: t.String(),
        code: t.String({ minLength: 2 }),
        name: t.Optional(t.String()),
        device_type: t.Optional(oneOf(["lorawan", "ip", "other"])),
        kind: t.Optional(oneOf(["end_device", "gateway", "virtual"])), // virtual (D88): computed, no hardware, no inventory item
        data_class: t.Optional(t.Nullable(oneOf(DATA_CLASS_CODES))),
      }),
      detail: { summary: "Add a device model", tags: ["platform"] },
    },
  )
  // D79: the kind of data a model's readings are (null = iot). Devices inherit it.
  .patch(
    "/api/platform/catalog/models/:code",
    async ({ request, set, params, body }) => {
      const ctx = await requirePlatformAdmin(request, set);
      if ("error" in ctx) return ctx;
      const [row] = await db.update(deviceModels).set({ data_class: body.data_class, updated_at: new Date() }).where(eq(deviceModels.code, params.code)).returning({ code: deviceModels.code });
      if (!row) {
        set.status = 404;
        return { error: "model not found" };
      }
      return { ok: true };
    },
    {
      params: t.Object({ code: t.String() }),
      body: t.Object({ data_class: t.Nullable(oneOf(DATA_CLASS_CODES)) }),
      detail: { summary: "Set a model's data class (D79)", tags: ["platform"] },
    },
  )
  .put(
    "/api/platform/catalog/models/:code/sensors/:type",
    async ({ request, set, params, body }) => {
      const ctx = await requirePlatformAdmin(request, set);
      if ("error" in ctx) return ctx;
      const [model] = await db.select().from(deviceModels).where(eq(deviceModels.code, params.code));
      if (!model) {
        set.status = 404;
        return { error: "model not found" };
      }
      const [known] = await db.select().from(sensorTypes).where(eq(sensorTypes.code, params.type));
      if (!known?.in_decoders) {
        set.status = 400;
        return { error: `"${params.type}" is not a sensor type any decoder emits (packages/go-parse record.ST)` };
      }
      await db
        .insert(deviceModelSensors)
        .values({ device_model_id: model.id, sensor_type: params.type, value_type: body.value_type ?? known.value_type ?? "float", data_class: body.data_class ?? null })
        .onConflictDoUpdate({
          target: [deviceModelSensors.device_model_id, deviceModelSensors.sensor_type],
          // data_class absent = unchanged (older callers don't send it); null = the model's class again
          set: { value_type: body.value_type ?? known.value_type ?? "float", ...(body.data_class !== undefined ? { data_class: body.data_class } : {}), updated_at: new Date() },
        });
      return { ok: true };
    },
    {
      params: t.Object({ code: t.String(), type: t.String() }),
      body: t.Object({ value_type: t.Optional(oneOf(["float", "int", "bool", "string"])), data_class: t.Optional(t.Nullable(oneOf(DATA_CLASS_CODES))) }),
      detail: { summary: "Declare a sensor type a model emits", tags: ["platform"] },
    },
  )
  .delete(
    "/api/platform/catalog/models/:code/sensors/:type",
    async ({ request, set, params }) => {
      const ctx = await requirePlatformAdmin(request, set);
      if ("error" in ctx) return ctx;
      const [model] = await db.select().from(deviceModels).where(eq(deviceModels.code, params.code));
      if (!model) {
        set.status = 404;
        return { error: "model not found" };
      }
      await db
        .delete(deviceModelSensors)
        .where(and(eq(deviceModelSensors.device_model_id, model.id), eq(deviceModelSensors.sensor_type, params.type)));
      return { ok: true };
    },
    { params: t.Object({ code: t.String(), type: t.String() }), detail: { summary: "Remove a model sensor type", tags: ["platform"] } },
  )
  .patch(
    "/api/platform/catalog/sensor-types/:code",
    async ({ request, set, params, body }) => {
      const ctx = await requirePlatformAdmin(request, set);
      if ("error" in ctx) return ctx;
      const [row] = await db
        .update(sensorTypes)
        .set({ ...body, updated_at: new Date() })
        .where(eq(sensorTypes.code, params.code))
        .returning({ code: sensorTypes.code });
      if (!row) {
        set.status = 404;
        return { error: "unknown sensor type" };
      }
      return { ok: true };
    },
    {
      params: t.Object({ code: t.String() }),
      body: t.Object({
        description: t.Optional(t.Nullable(t.String())),
      }),
      // unit, kind and value type are the decoders' definition (packages/go-parse record.Units, D86), not editable
      detail: { summary: "Edit a sensor type's description", tags: ["platform"] },
    },
  );
