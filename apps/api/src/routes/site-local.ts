// On a managed site (D84 step 3): its own zc-agent applies the configuration the managing platform sent
// (src/sites/config.ts there) to THIS install. Same ids as the platform: the org, the devices, the catalog
// rows they need. Devices the platform no longer assigns here are disabled (allow = false), never deleted:
// their history stays. Teams, assets and users stay local.
//
//   POST /api/site/apply   Authorization: Bearer {sites.localToken}   body: the config document
import { Elysia, t } from "elysia";
import { createHash, timingSafeEqual } from "node:crypto";
import { and, eq, getTableColumns, notInArray, sql, type Table } from "drizzle-orm";
import { ownerDb as db } from "../db/client";
import { organization } from "../db/auth/schema";
import { deviceCredentials, deviceModelSensors, deviceModels, deviceVendors, devices, sensorTypes } from "../db/schema";
import { orgApps } from "../db/projects/schema";
import { plans, subscription } from "../db/billing/schema";
import { setting } from "../settings/store";
import { SITE_CONFIG_SCHEMA } from "../sites/config";

type Row = Record<string, unknown>;

function sameToken(a: string, b: string) {
  const x = createHash("sha256").update(a).digest();
  const y = createHash("sha256").update(b).digest();
  return timingSafeEqual(x, y);
}

// JSON brought timestamps as strings; drizzle wants Date objects for them.
function dates(row: Row) {
  const out: Row = {};
  for (const [k, v] of Object.entries(row)) out[k] = typeof v === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/.test(v) && /(_at|At)$/.test(k) ? new Date(v) : v;
  return out;
}

// Only the columns this install's table has (an older or newer platform may send more or fewer).
function columnsOf(table: Table) {
  return new Set(Object.keys(getTableColumns(table)));
}
function pick(row: Row, cols: Set<string>) {
  return Object.fromEntries(Object.entries(dates(row)).filter(([k]) => cols.has(k)));
}

export const siteLocalRoutes = new Elysia().post(
  "/api/site/apply",
  async ({ request, set, body }) => {
    const token = setting("sites.localToken");
    const got = (request.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
    if (!token || !got || !sameToken(token, got)) {
      set.status = 401;
      return { error: "not a site, or a wrong local token (sites.localToken / ZC_LOCAL_TOKEN)" };
    }
    if (body.schema > SITE_CONFIG_SCHEMA) {
      set.status = 400;
      return { error: `configuration schema ${body.schema} is newer than this install understands (${SITE_CONFIG_SCHEMA}): update the site first` };
    }
    const org = body.org;
    if (!org) {
      set.status = 400;
      return { error: "no organization in the configuration" };
    }
    const skipped: string[] = [];
    let applied = 0;
    let disabled = 0;
    await db.transaction(async (tx) => {
      // the org, with the platform's id (its slug may be taken here by another org: then keep the local slug)
      const [byId] = await tx.select().from(organization).where(eq(organization.id, org.id));
      if (!byId) {
        const [slugTaken] = await tx.select({ id: organization.id }).from(organization).where(eq(organization.slug, org.slug));
        await tx.insert(organization).values({ id: org.id, name: org.name, slug: slugTaken ? `${org.slug}-site` : org.slug });
        const [plan] = await tx.select({ code: plans.code }).from(plans).where(eq(plans.code, body.plan ?? ""));
        if (plan) await tx.insert(subscription).values({ plan: plan.code, referenceId: org.id, status: "active", periodStart: new Date() });
      } else if (byId.name !== org.name) {
        await tx.update(organization).set({ name: org.name }).where(eq(organization.id, org.id));
      }
      for (const app of body.apps) await tx.insert(orgApps).values({ organizationId: org.id, appSlug: app, config: {} }).onConflictDoNothing();

      // catalog rows the devices need (kept as they are here when they already exist)
      const tCols = columnsOf(sensorTypes);
      for (const st of body.sensorTypes ?? []) await tx.insert(sensorTypes).values(pick(st, tCols) as typeof sensorTypes.$inferInsert).onConflictDoNothing();
      // Catalog rows are matched by code, not id: this install may already have them under its own ids
      // (the migrations seed the catalog), so the platform's vendor/model ids are mapped to the local ones.
      const vCols = columnsOf(deviceVendors);
      const vendorId = new Map<string, string>(); // platform id -> local id
      for (const v of body.vendors) {
        await tx.insert(deviceVendors).values(pick(v, vCols) as typeof deviceVendors.$inferInsert).onConflictDoNothing();
        const [local] = await tx.select({ id: deviceVendors.id }).from(deviceVendors).where(eq(deviceVendors.code, String(v.code)));
        if (local) vendorId.set(String(v.id), local.id);
      }
      const mCols = columnsOf(deviceModels);
      const modelId = new Map<string, string>();
      for (const m of body.models) {
        const row = { ...pick(m, mCols), vendor_id: vendorId.get(String(m.vendor_id)) ?? m.vendor_id } as typeof deviceModels.$inferInsert;
        await tx.insert(deviceModels).values(row).onConflictDoNothing();
        const [local] = await tx.select({ id: deviceModels.id }).from(deviceModels).where(eq(deviceModels.code, String(m.code)));
        if (local) modelId.set(String(m.id), local.id);
      }
      const sCols = columnsOf(deviceModelSensors);
      for (const ms of body.modelSensors) {
        const local = modelId.get(String(ms.device_model_id));
        if (!local) continue;
        const exists = await tx
          .select({ id: deviceModelSensors.id })
          .from(deviceModelSensors)
          .where(and(eq(deviceModelSensors.device_model_id, local), eq(deviceModelSensors.sensor_type, String(ms.sensor_type))));
        if (!exists.length) await tx.insert(deviceModelSensors).values({ ...pick(ms, sCols), device_model_id: local } as typeof deviceModelSensors.$inferInsert).onConflictDoNothing();
      }
      const known = new Set((await tx.select({ code: deviceModels.code }).from(deviceModels)).map((r) => r.code));

      // devices: insert or update with the platform's id; marked as managed by the platform
      const dCols = columnsOf(devices);
      const ids: string[] = [];
      for (const d of body.devices) {
        const id = String(d.id);
        if (!known.has(String(d.device_model))) {
          skipped.push(`${id}: unknown model ${d.device_model}`);
          continue;
        }
        const row = { ...pick(d, dCols), organization_id: org.id, team_id: null, asset_id: null, metadata: { ...((d.metadata as Row) ?? {}), siteManaged: true } } as typeof devices.$inferInsert;
        const { id: _id, organization_id: _o, ...update } = row as Row;
        await tx.insert(devices).values(row).onConflictDoUpdate({ target: devices.id, set: { ...(update as Partial<typeof devices.$inferInsert>), updated_at: new Date() } });
        ids.push(id);
        applied++;
      }
      for (const c of body.credentials) {
        if (!ids.includes(c.device_id)) continue;
        await tx.insert(deviceCredentials).values(c).onConflictDoUpdate({ target: deviceCredentials.device_id, set: { secret_sha256: c.secret_sha256, active: c.active, rotated_at: new Date() } });
      }
      // no longer assigned here: disabled, history kept
      const gone = await tx
        .update(devices)
        .set({ allow: false, updated_at: new Date() })
        .where(and(eq(devices.organization_id, org.id), sql`${devices.metadata}->>'siteManaged' = 'true'`, eq(devices.allow, true), ids.length ? notInArray(devices.id, ids) : undefined))
        .returning({ id: devices.id });
      disabled = gone.length;
    });
    return { ok: true, version: body.version, applied, disabled, skipped };
  },
  {
    body: t.Object(
      {
        version: t.String({ maxLength: 40 }),
        schema: t.Integer(),
        org: t.Union([t.Object({ id: t.String({ format: "uuid" }), slug: t.String({ maxLength: 80 }), name: t.String({ maxLength: 200 }) }), t.Null()]),
        plan: t.Optional(t.String()),
        apps: t.Array(t.String({ maxLength: 40 })),
        sensorTypes: t.Optional(t.Array(t.Record(t.String(), t.Any()))),
        vendors: t.Array(t.Record(t.String(), t.Any())),
        models: t.Array(t.Record(t.String(), t.Any())),
        modelSensors: t.Array(t.Record(t.String(), t.Any())),
        devices: t.Array(t.Record(t.String(), t.Any())),
        credentials: t.Array(t.Object({ device_id: t.String({ format: "uuid" }), secret_sha256: t.String({ pattern: "^[0-9a-f]{64}$" }), active: t.Boolean() })),
      },
      { additionalProperties: true },
    ),
    detail: { summary: "On a site: apply the configuration its managing platform sent (D84 step 3)", tags: ["sites"] },
  },
);
