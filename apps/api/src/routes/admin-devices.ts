// Admin console, part 2 (apps/docs/src/content/docs/engineering/decisions.md D6): devices, device credentials and device
// groups for one org, plus the read side of the global device catalog. The registry app
// (src/routes/registry.ts) stays the operator tool for assets/sensors/Modbus routing; this is the
// governance side -- which team owns a device, who can see its data, whether it may connect.
//
//   GET    /api/orgs/:org/admin/devices                  devices + groups + catalog models + assets + teams
//   POST   /api/orgs/:org/devices                        create (plan limit: maxDevices)
//   PATCH  /api/orgs/:org/devices/:id                    team / visibility / allow / identifiers / asset
//   DELETE /api/orgs/:org/devices/:id
//   POST   /api/orgs/:org/devices/:id/credential         issue or rotate -> { token } shown once
//   DELETE /api/orgs/:org/devices/:id/credential         revoke
//   POST   /api/orgs/:org/device-groups                  create (plan limit: maxDeviceGroups)
//   PATCH  /api/orgs/:org/device-groups/:id              name / description / visibility
//   DELETE /api/orgs/:org/device-groups/:id
//   PUT    /api/orgs/:org/device-groups/:id/devices/:deviceId     add a device
//   DELETE /api/orgs/:org/device-groups/:id/devices/:deviceId
//   PUT    /api/orgs/:org/device-groups/:id/sensor-types/:type    expose a sensor type { visibility }
//   DELETE /api/orgs/:org/device-groups/:id/sensor-types/:type
//
// Every write is scoped by organization_id in its WHERE; cross-org ids are additionally rejected
// by the composite same-org foreign keys (src/db/schema.ts), surfaced here as 400.
import { DATA_CLASS_CODES } from "@zc8/types";
import { Elysia, t } from "elysia";
import { and, asc, eq } from "drizzle-orm";
import { db } from "../db/client";
import { requireOrgAdmin } from "../access/org-admin";
import { checkLimit } from "../billing/limits";
import { registerDevice, registerFailure } from "../devices/register";
import { issueDeviceCredential, revokeDeviceCredential } from "../devices/credentials";
import {
  assets,
  deviceCredentials,
  deviceGroupDevices,
  deviceGroupSensorTypes,
  deviceGroups,
  deviceModelSensors,
  deviceModels,
  deviceVendors,
  devices,
  sensorTypes,
  VISIBILITIES,
} from "../db/schema";
import { projects } from "../db/projects/schema";
import { slugify } from "../lib/slug";
import { oneOf } from "../lib/one-of";

// Same SQLSTATE extraction as src/routes/registry.ts (bun-sql nests it under cause.errno).
function pgCode(err: unknown): string | undefined {
  const cause = (err as { cause?: { errno?: string } } | null)?.cause;
  return cause?.errno;
}

const visibility = oneOf(VISIBILITIES);
const orgParam = t.Object({ org: t.String() });
const idParams = t.Object({ org: t.String(), id: t.String() });

export const adminDeviceRoutes = new Elysia()
  .get(
    "/api/orgs/:org/admin/devices",
    async ({ request, set, params }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      const orgId = ctx.org.id;
      const [deviceRows, groupRows, memberRows, sensorTypeRows, modelRows, assetRows, teamRows] = await Promise.all([
        db
          .select({
            id: devices.id,
            device_model: devices.device_model,
            device_type: devices.device_type,
            serial_number: devices.serial_number,
            dev_eui: devices.dev_eui,
            mac_address: devices.mac_address,
            team_id: devices.team_id,
            visibility: devices.visibility,
            data_class: devices.data_class,
            allow: devices.allow,
            asset_id: devices.asset_id,
            created_at: devices.created_at,
            credential_active: deviceCredentials.active,
            credential_rotated_at: deviceCredentials.rotated_at,
          })
          .from(devices)
          .leftJoin(deviceCredentials, eq(deviceCredentials.device_id, devices.id))
          .where(eq(devices.organization_id, orgId))
          .orderBy(asc(devices.device_model), asc(devices.serial_number)),
        db.select().from(deviceGroups).where(eq(deviceGroups.organization_id, orgId)).orderBy(asc(deviceGroups.name)),
        db.select().from(deviceGroupDevices).where(eq(deviceGroupDevices.organization_id, orgId)),
        db
          .select({ group: deviceGroupSensorTypes.device_group_id, sensor_type: deviceGroupSensorTypes.sensor_type, visibility: deviceGroupSensorTypes.visibility })
          .from(deviceGroupSensorTypes)
          .innerJoin(deviceGroups, eq(deviceGroups.id, deviceGroupSensorTypes.device_group_id))
          .where(eq(deviceGroups.organization_id, orgId)),
        db
          .select({ code: deviceModels.code, name: deviceModels.name, device_type: deviceModels.device_type, kind: deviceModels.kind, data_class: deviceModels.data_class, vendor: deviceVendors.name })
          .from(deviceModels)
          .innerJoin(deviceVendors, eq(deviceVendors.id, deviceModels.vendor_id))
          .orderBy(asc(deviceVendors.name), asc(deviceModels.code)),
        db.select({ id: assets.id, name: assets.asset_name, slug: assets.asset_slug }).from(assets).where(eq(assets.organization_id, orgId)).orderBy(asc(assets.asset_name)),
        db.select({ id: projects.id, slug: projects.slug, displayName: projects.displayName }).from(projects).where(eq(projects.organizationId, orgId)),
      ]);
      return {
        devices: deviceRows.map((d) => ({
          ...d,
          credential: d.credential_active === null ? "none" : d.credential_active ? "active" : "revoked",
          groups: memberRows.filter((m) => m.device_id === d.id).map((m) => m.device_group_id),
        })),
        groups: groupRows.map((g) => ({
          ...g,
          devices: memberRows.filter((m) => m.device_group_id === g.id).map((m) => m.device_id),
          sensorTypes: sensorTypeRows.filter((s) => s.group === g.id).map(({ sensor_type, visibility }) => ({ sensor_type, visibility })),
        })),
        models: modelRows,
        assets: assetRows,
        teams: teamRows.map((t) => ({ id: t.id, slug: t.slug, name: t.displayName?.pt ?? t.displayName?.en ?? t.slug })),
      };
    },
    { params: orgParam, detail: { summary: "Org devices & device groups (admin)", tags: ["admin"] } },
  )

  // ── devices ─────────────────────────────────────────────────────────────────────────────
  .post(
    "/api/orgs/:org/devices",
    async ({ request, set, params, body }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      // D88: the one way in
      try {
        const row = await registerDevice(db, {
          orgId: ctx.org.id,
          model: body.device_model,
          via: "devices",
          createdBy: ctx.userId,
          gatewayId: body.gateway_id,
          serial: body.serial_number,
          devEui: body.dev_eui,
          mac: body.mac_address,
          teamId: body.team_id,
          visibility: body.visibility,
          assetId: body.asset_id,
          catalogSensors: false,
        });
        set.status = 201;
        return row;
      } catch (err) {
        const f = registerFailure(err);
        if (!f) throw err;
        set.status = f.status;
        return { error: f.error };
      }
    },
    {
      params: orgParam,
      body: t.Object({
        device_model: t.String(),
        serial_number: t.Optional(t.String()),
        dev_eui: t.Optional(t.String()),
        gateway_id: t.Optional(t.String()),
        mac_address: t.Optional(t.String()),
        team_id: t.Optional(t.Nullable(t.String())),
        visibility: t.Optional(visibility),
        asset_id: t.Optional(t.Nullable(t.String())),
      }),
      detail: { summary: "Create a device", tags: ["admin"] },
    },
  )
  .patch(
    "/api/orgs/:org/devices/:id",
    async ({ request, set, params, body }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      try {
        const [row] = await db
          .update(devices)
          .set({ ...body, updated_at: new Date() })
          .where(and(eq(devices.id, params.id), eq(devices.organization_id, ctx.org.id)))
          .returning({ id: devices.id, asset_id: devices.asset_id });
        if (!row) {
          set.status = 404;
          return { error: "device not found" };
        }
        return { ok: true };
      } catch (err) {
        if (pgCode(err) === "23503") {
          set.status = 400;
          return { error: "team_id or asset_id is not part of this organization" };
        }
        throw err;
      }
    },
    {
      params: idParams,
      body: t.Object({
        team_id: t.Optional(t.Nullable(t.String())),
        visibility: t.Optional(visibility),
        allow: t.Optional(t.Boolean()),
        serial_number: t.Optional(t.Nullable(t.String())),
        dev_eui: t.Optional(t.Nullable(t.String())),
        mac_address: t.Optional(t.Nullable(t.String())),
        asset_id: t.Optional(t.Nullable(t.String())),
        // D79: the device's data class when it differs from its model's; null = the model's
        data_class: t.Optional(t.Nullable(oneOf(DATA_CLASS_CODES))),
      }),
      detail: { summary: "Update a device", tags: ["admin"] },
    },
  )
  .delete(
    "/api/orgs/:org/devices/:id",
    async ({ request, set, params }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      const [row] = await db
        .delete(devices)
        .where(and(eq(devices.id, params.id), eq(devices.organization_id, ctx.org.id)))
        .returning({ id: devices.id });
      if (!row) {
        set.status = 404;
        return { error: "device not found" };
      }
      return { ok: true };
    },
    { params: idParams, detail: { summary: "Delete a device (and its sensors)", tags: ["admin"] } },
  )
  .post(
    "/api/orgs/:org/devices/:id/credential",
    async ({ request, set, params }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      const [device] = await db
        .select({ id: devices.id })
        .from(devices)
        .where(and(eq(devices.id, params.id), eq(devices.organization_id, ctx.org.id)));
      if (!device) {
        set.status = 404;
        return { error: "device not found" };
      }
      const { token } = await issueDeviceCredential(device.id);
      // The only time the secret leaves the server.
      set.headers["cache-control"] = "no-store";
      return { token };
    },
    { params: idParams, detail: { summary: "Issue or rotate a device's NATS credential (token shown once)", tags: ["admin"] } },
  )
  .delete(
    "/api/orgs/:org/devices/:id/credential",
    async ({ request, set, params }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      const [device] = await db
        .select({ id: devices.id })
        .from(devices)
        .where(and(eq(devices.id, params.id), eq(devices.organization_id, ctx.org.id)));
      if (!device) {
        set.status = 404;
        return { error: "device not found" };
      }
      await revokeDeviceCredential(device.id);
      return { ok: true };
    },
    { params: idParams, detail: { summary: "Revoke a device's NATS credential", tags: ["admin"] } },
  )

  // ── device groups ───────────────────────────────────────────────────────────────────────
  .post(
    "/api/orgs/:org/device-groups",
    async ({ request, set, params, body }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      const overLimit = await checkLimit(ctx.org.id, "deviceGroups");
      if (overLimit) {
        set.status = 402;
        return { error: overLimit };
      }
      try {
        const [row] = await db
          .insert(deviceGroups)
          .values({
            organization_id: ctx.org.id,
            team_id: body.team_id,
            slug: slugify(body.name),
            name: body.name,
            description: body.description ?? null,
            visibility: body.visibility ?? "team",
            created_by: ctx.userId,
          })
          .returning();
        set.status = 201;
        return row;
      } catch (err) {
        if (pgCode(err) === "23505") {
          set.status = 409;
          return { error: "this team already has a group with that name" };
        }
        if (pgCode(err) === "23503") {
          set.status = 400;
          return { error: "team_id is not part of this organization" };
        }
        throw err;
      }
    },
    {
      params: orgParam,
      body: t.Object({
        team_id: t.String(),
        name: t.String({ minLength: 1, maxLength: 120 }),
        description: t.Optional(t.String()),
        visibility: t.Optional(visibility),
      }),
      detail: { summary: "Create a device group", tags: ["admin"] },
    },
  )
  .patch(
    "/api/orgs/:org/device-groups/:id",
    async ({ request, set, params, body }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      const [row] = await db
        .update(deviceGroups)
        .set({ ...body, updated_at: new Date() })
        .where(and(eq(deviceGroups.id, params.id), eq(deviceGroups.organization_id, ctx.org.id)))
        .returning({ id: deviceGroups.id });
      if (!row) {
        set.status = 404;
        return { error: "group not found" };
      }
      return { ok: true };
    },
    {
      params: idParams,
      body: t.Object({
        name: t.Optional(t.String({ minLength: 1, maxLength: 120 })),
        description: t.Optional(t.Nullable(t.String())),
        visibility: t.Optional(visibility),
      }),
      detail: { summary: "Update a device group", tags: ["admin"] },
    },
  )
  .delete(
    "/api/orgs/:org/device-groups/:id",
    async ({ request, set, params }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      const [row] = await db
        .delete(deviceGroups)
        .where(and(eq(deviceGroups.id, params.id), eq(deviceGroups.organization_id, ctx.org.id)))
        .returning({ id: deviceGroups.id });
      if (!row) {
        set.status = 404;
        return { error: "group not found" };
      }
      return { ok: true };
    },
    { params: idParams, detail: { summary: "Delete a device group", tags: ["admin"] } },
  )
  .put(
    "/api/orgs/:org/device-groups/:id/devices/:deviceId",
    async ({ request, set, params }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      try {
        await db
          .insert(deviceGroupDevices)
          .values({ organization_id: ctx.org.id, device_group_id: params.id, device_id: params.deviceId, assigned_by: ctx.userId })
          .onConflictDoNothing();
        return { ok: true };
      } catch (err) {
        if (pgCode(err) === "23503") {
          set.status = 400;
          return { error: "group or device is not part of this organization" };
        }
        throw err;
      }
    },
    { params: t.Object({ org: t.String(), id: t.String(), deviceId: t.String() }), detail: { summary: "Add a device to a group", tags: ["admin"] } },
  )
  .delete(
    "/api/orgs/:org/device-groups/:id/devices/:deviceId",
    async ({ request, set, params }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      await db
        .delete(deviceGroupDevices)
        .where(
          and(
            eq(deviceGroupDevices.organization_id, ctx.org.id),
            eq(deviceGroupDevices.device_group_id, params.id),
            eq(deviceGroupDevices.device_id, params.deviceId),
          ),
        );
      return { ok: true };
    },
    { params: t.Object({ org: t.String(), id: t.String(), deviceId: t.String() }), detail: { summary: "Remove a device from a group", tags: ["admin"] } },
  )
  .put(
    "/api/orgs/:org/device-groups/:id/sensor-types/:type",
    async ({ request, set, params, body }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      const [group] = await db
        .select({ id: deviceGroups.id })
        .from(deviceGroups)
        .where(and(eq(deviceGroups.id, params.id), eq(deviceGroups.organization_id, ctx.org.id)));
      if (!group) {
        set.status = 404;
        return { error: "group not found" };
      }
      // Only a sensor type some device in the group can actually emit, per the catalog
      // (device_model_sensors for those devices' models) -- never free text.
      const [emitted] = await db
        .select({ sensor_type: deviceModelSensors.sensor_type })
        .from(deviceGroupDevices)
        .innerJoin(devices, eq(devices.id, deviceGroupDevices.device_id))
        .innerJoin(deviceModels, eq(deviceModels.code, devices.device_model))
        .innerJoin(deviceModelSensors, eq(deviceModelSensors.device_model_id, deviceModels.id))
        .where(and(eq(deviceGroupDevices.device_group_id, group.id), eq(deviceModelSensors.sensor_type, params.type)))
        .limit(1);
      if (!emitted) {
        set.status = 400;
        return { error: `no device in this group emits "${params.type}" (per the device catalog)` };
      }
      await db
        .insert(deviceGroupSensorTypes)
        .values({ device_group_id: group.id, sensor_type: params.type, visibility: body.visibility })
        .onConflictDoUpdate({
          target: [deviceGroupSensorTypes.device_group_id, deviceGroupSensorTypes.sensor_type],
          set: { visibility: body.visibility },
        });
      return { ok: true };
    },
    {
      params: t.Object({ org: t.String(), id: t.String(), type: t.String() }),
      body: t.Object({ visibility }),
      detail: { summary: "Expose a sensor type in a group, with its visibility", tags: ["admin"] },
    },
  )
  .delete(
    "/api/orgs/:org/device-groups/:id/sensor-types/:type",
    async ({ request, set, params }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      const [group] = await db
        .select({ id: deviceGroups.id })
        .from(deviceGroups)
        .where(and(eq(deviceGroups.id, params.id), eq(deviceGroups.organization_id, ctx.org.id)));
      if (!group) {
        set.status = 404;
        return { error: "group not found" };
      }
      await db
        .delete(deviceGroupSensorTypes)
        .where(and(eq(deviceGroupSensorTypes.device_group_id, group.id), eq(deviceGroupSensorTypes.sensor_type, params.type)));
      return { ok: true };
    },
    { params: t.Object({ org: t.String(), id: t.String(), type: t.String() }), detail: { summary: "Stop exposing a sensor type", tags: ["admin"] } },
  )

  // ── catalog (read, any signed-in admin) ───────────────────────────────────────────────────
  .get(
    "/api/catalog/models/:code/sensors",
    async ({ params }) =>
      db
        .select({ sensor_type: deviceModelSensors.sensor_type, unit: sensorTypes.unit, kind: sensorTypes.kind, value_type: deviceModelSensors.value_type })
        .from(deviceModelSensors)
        .innerJoin(deviceModels, eq(deviceModels.id, deviceModelSensors.device_model_id))
        .innerJoin(sensorTypes, eq(sensorTypes.code, deviceModelSensors.sensor_type))
        .where(eq(deviceModels.code, params.code)),
    { params: t.Object({ code: t.String() }), detail: { summary: "Sensor types a device model emits", tags: ["catalog"] } },
  );
