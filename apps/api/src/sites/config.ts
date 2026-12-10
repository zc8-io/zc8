// D84 step 3: what a site's own zc8 should hold, sent in its desired state and applied there by its zc-agent
// (POST /api/site/apply on the site, src/routes/site-local.ts). The site uses the SAME ids as this platform --
// the org, the devices -- so the data it relays back needs no translation and a device keeps its history
// wherever it is read. Catalog rows (vendors, models, model sensors) travel with the devices that need them.
// Device NATS logins travel as SHA-256 hashes only (what nats-auth checks), never as tokens.
import { createHash } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { ownerDb as db } from "../db/client";
import { organization } from "../db/auth/schema";
import { deviceCredentials, deviceModelSensors, deviceModels, deviceVendors, devices, sensorTypes } from "../db/schema";
import { siteDevices, type Site } from "../db/sites/schema";
import { getOrgLimits } from "../billing/limits";

export const SITE_CONFIG_SCHEMA = 1;

// Drop the bookkeeping columns: the site keeps its own created/updated times.
function strip<T extends Record<string, unknown>>(row: T) {
  const { created_at: _c, updated_at: _u, createdAt: _c2, updatedAt: _u2, created_by: _b, ...rest } = row as Record<string, unknown>;
  return rest;
}

export async function siteConfig(s: Site) {
  const [org] = await db.select({ id: organization.id, slug: organization.slug, name: organization.name }).from(organization).where(eq(organization.id, s.organizationId));
  const ids = (await db.select({ id: siteDevices.deviceId }).from(siteDevices).where(eq(siteDevices.siteId, s.id))).map((r) => r.id);
  const devs = ids.length ? await db.select().from(devices).where(inArray(devices.id, ids)) : [];
  const codes = [...new Set(devs.map((d) => d.device_model))];
  const models = codes.length ? await db.select().from(deviceModels).where(inArray(deviceModels.code, codes)) : [];
  const vendorIds = [...new Set(models.map((m) => m.vendor_id))];
  const vendors = vendorIds.length ? await db.select().from(deviceVendors).where(inArray(deviceVendors.id, vendorIds)) : [];
  const sensors = models.length ? await db.select().from(deviceModelSensors).where(inArray(deviceModelSensors.device_model_id, models.map((m) => m.id))) : [];
  const typeCodes = [...new Set(sensors.map((x) => x.sensor_type))];
  const types = typeCodes.length ? await db.select().from(sensorTypes).where(inArray(sensorTypes.code, typeCodes)) : [];
  const creds = ids.length ? await db.select().from(deviceCredentials).where(inArray(deviceCredentials.device_id, ids)) : [];
  const body = {
    schema: SITE_CONFIG_SCHEMA,
    org: org ?? null,
    plan: (await getOrgLimits(s.organizationId)).code,
    apps: [...s.apps].sort(),
    sensorTypes: types.map(strip),
    vendors: vendors.map(strip),
    models: models.map(strip),
    modelSensors: sensors.map(strip),
    // team ids aren't sent: teams are this platform's; at the site a device is the org's
    devices: devs.sort((a, b) => a.id.localeCompare(b.id)).map((d) => ({ ...strip(d), team_id: null, asset_id: null, parent_device_id: d.parent_device_id && ids.includes(d.parent_device_id) ? d.parent_device_id : null })),
    credentials: creds.map((c) => ({ device_id: c.device_id, secret_sha256: c.secret_sha256, active: c.active })),
  };
  const version = createHash("sha256").update(JSON.stringify(body)).digest("hex").slice(0, 16);
  return { version, ...body };
}
