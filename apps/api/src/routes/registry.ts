// Device/asset/sensor/bus registry — CRUD on top of the Postgres tables in src/db/schema.ts,
// replacing parse-mqtt-to-influxdb3's sensors.json/devices.json/assets.json/device_channels.json
// as the source of truth (see scripts/import-registry.ts for the one-time bootstrap from those
// files).
//
// Access (src/access/guard.ts): every route, reads included, needs either a user session whose
// active org has the "registry" app -- every query then narrowed to that org (inOrg below), and
// creates forced into it -- or the service token (internal callers)
//, which sees and writes every org. Cross-org references (a device on another
// org's asset, a sensor on another org's device, ...) are impossible regardless: composite
// (organization_id, *_id) foreign keys in src/db/schema.ts reject them at the database.
//
// Request and response bodies are snake_case throughout (asset_name, device_id, ...), matching
// this project's own documented convention for JSON bodies (see README.md's "Naming convention")
// and the schema's own column-matching TS property names — there's no camelCase/snake_case
// translation layer anywhere in this file.
//
// Endpoints return the raw stored rows, not computed/joined values (e.g. a sensor's *effective*
// asset — `sensor.asset_id ?? device.asset_id` — is a concern for whoever consumes this data for
// filtering/display, not something baked into the registry's own CRUD surface).

import { inventoryCodes, setDeviceInventory } from "../inventory/device-link";
import { registerDevice, registerFailure } from "../devices/register";
import { placeFailure, placeParentProblem, registerEquipment, registerPoint } from "../places/register";
import { locateAsset, locateDevice } from "../places/locate";
import { Elysia, t } from "elysia";
import { eq, and, desc, inArray, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import { db } from "../db/client";
import { assets, assetPlacements, deviceInstallations, devices, sensors, deviceBuses, modbusChannels, deviceModels, deviceVendors, deviceModelSensors, PLACE_KINDS, VISIBILITIES, type PlaceKind } from "../db/schema";
import { isAircraftModel } from "@zc8/types";
import { organization, user } from "../db/auth/schema";
import { isDenied, legacyDataOrg, resolveAccess, type Access } from "../access/guard";
import { canEditTeamRow, teamRights, type TeamRights } from "../access/team-rights";
import { projects } from "../db/projects/schema";
import { lnsDevices, lnsGateways } from "../db/lns/schema";
import { lastStatesOf } from "../live/last";
import { queryLatest } from "./timeseries";
import { oneOf } from "../lib/one-of";

const ASSET_SLUG_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const DEVICE_TYPES = ["lorawan", "ip"] as const;

// Postgres error codes: 23505 = unique_violation, 23503 = foreign_key_violation. Both are
// expected, user-correctable input errors (a duplicate slug, a reference to an id that doesn't
// exist) — worth a clean 4xx instead of a raw 500 with a driver-specific error message.
//
// Drizzle wraps the real driver error in a DrizzleQueryError; Bun's native SQL client (see
// src/db/client.ts) then nests the actual Postgres error under `.cause`, with the SQLSTATE at
// `.cause.errno` — *not* `.cause.code`, which instead holds a generic Bun-specific string
// ("ERR_POSTGRES_SERVER_ERROR") that's the same for every server-side Postgres error regardless
// of which constraint failed. Confirmed by triggering a real unique-violation and logging the
// full error shape rather than guessing.
function pgErrorCode(err: unknown): string | undefined {
  if (typeof err !== "object" || err === null || !("cause" in err)) return undefined;
  const cause = (err as { cause?: unknown }).cause;
  if (typeof cause !== "object" || cause === null || !("errno" in cause)) return undefined;
  return (cause as { errno?: string }).errno;
}

// read: the three lists (devices, assets, sensors) also serve the Live app's feed (D59) -- names
// for what streams by; every write still needs the Devices app.
async function registryAccess(request: Request, set: { status?: number | string }, read = false): Promise<Access | { error: string }> {
  const access = await resolveAccess(request, read ? ["devices", "live"] : ["devices"]);
  if (isDenied(access)) {
    set.status = access.status;
    return { error: access.error };
  }
  return access;
}

// Narrows a query to the caller's org; undefined (no extra predicate) for the service token.
// drizzle's and() drops undefined operands, so and(eq(id), inOrg(...)) is always safe.
function inOrg(column: Parameters<typeof eq>[0], access: Access): SQL | undefined {
  return access.kind === "user" ? eq(column, access.orgId) : undefined;
}

// Org for a new row: a user's own active org, never one named in the body; the service token may
// name one, else LEGACY_DATA_ORG (resolveOrgId).
// Channels inherit their org from bus -> device; scope by the caller's devices' buses.
function channelInOrg(access: Access): SQL | undefined {
  if (access.kind !== "user") return undefined;
  return inArray(
    modbusChannels.device_bus_id,
    db
      .select({ id: deviceBuses.id })
      .from(deviceBuses)
      .innerJoin(devices, eq(devices.id, deviceBuses.device_id))
      .where(eq(devices.organization_id, access.orgId)),
  );
}

// Devices restricted to a team (visibility "team", D43) are hidden from everyone but that team's
// members and org owners/admins; service callers (the Go loaders) see everything.
async function deviceVisible(access: Access): Promise<SQL | undefined> {
  if (access.kind !== "user") return undefined;
  const r = await teamRights(access);
  if (r.orgAdmin) return undefined;
  return r.member.size ? or(ne(devices.visibility, "team"), inArray(devices.team_id, [...r.member])) : ne(devices.visibility, "team");
}

// Who may set a device's team / visibility (D43): any member creates org devices; only a team's
// members may give it to that team or restrict it to it; moving it from a team takes that team's
// lead (or an org owner/admin), and taking an org device into a team takes an org owner/admin.
function teamChangeError(r: TeamRights, current: { team_id: string | null; visibility: string } | null, next: { team_id?: string | null; visibility?: string }): string | null {
  if (r.orgAdmin || r.service) return null;
  const team = next.team_id !== undefined ? next.team_id : (current?.team_id ?? null);
  if (next.team_id !== undefined && next.team_id !== (current?.team_id ?? null)) {
    if (next.team_id && !r.member.has(next.team_id)) return "you can only give a device to a team you belong to";
    if (current && (current.team_id ? !r.lead.has(current.team_id) : true)) return "only org owners/admins and the owning team's leads can move a device between teams";
  }
  if ((next.visibility ?? current?.visibility) === "team" && !team) return "a device restricted to a team needs a team";
  if (next.visibility !== undefined && next.visibility !== current?.visibility && team && !r.member.has(team)) return "only the device's team can change who sees it";
  return null;
}

const orgForCreate = async (access: Access, explicit: string | null | undefined) =>
  access.kind === "user" ? access.orgId : resolveOrgId(explicit);

const idParam = t.Object({ id: t.String() });

// Tenancy for this legacy token-authenticated surface (no session, so no "current org"): a write
// may name its organization_id explicitly; otherwise it lands in LEGACY_DATA_ORG (an org
// slug, "imt" for the single-tenant registry this replaced). Neither -> 400, never a guess.
// Sensors never take one: they inherit their device's org.
async function resolveOrgId(explicit: string | null | undefined): Promise<string | null> {
  if (explicit) return explicit;
  const slug = legacyDataOrg();
  if (!slug) return null;
  const [org] = await db.select({ id: organization.id }).from(organization).where(eq(organization.slug, slug));
  return org?.id ?? null;
}

const NO_ORG = { error: "organization_id is required (or set LEGACY_DATA_ORG on the API)" };

// Coordinates reuse this project's own existing convention: packages/go-parse's AT101 asset
// tracker decoder already writes sensor_type "latitude"/"longitude" (record.go) — full words,
// not Google Maps JS SDK's internal lat/lng shorthand or GIS's abbreviated "lon". altitude
// follows the same full-word style for consistency. Stored in assets.asset_coords (jsonb,
// previously unused/undefined shape) rather than new columns — no migration needed.
const coordsSchema = t.Object({
  latitude: t.Number(),
  longitude: t.Number(),
  altitude: t.Optional(t.Nullable(t.Number())),
});

// 23503 = foreign_key_violation on DELETE means other rows still reference this one — a
// real, user-correctable state (detach/delete the dependents first), not a 500.
function deleteFkError(entity: string, dependents: string): { error: string } {
  return { error: `cannot delete this ${entity}: ${dependents} still reference it` };
}

// Asset edits (DECISIONS.md D35): org owners/admins and the service token edit any asset; a team
// lead edits the assets owned by their team (assets.team_id); everyone else only reads. Moving an
// asset between owners needs the right on both sides.
// D86: installation rows with the asset's current name (or the name it had) and who did it.
async function installationRows(where: SQL) {
  const by = sql<string | null>`(select ${user.name} from ${user} where ${user.id} = ${deviceInstallations.installed_by})`;
  const rb = sql<string | null>`(select ${user.name} from ${user} where ${user.id} = ${deviceInstallations.removed_by})`;
  return db
    .select({
      id: deviceInstallations.id,
      device_id: deviceInstallations.device_id,
      device_model: devices.device_model,
      serial_number: devices.serial_number,
      dev_eui: devices.dev_eui,
      asset_id: deviceInstallations.asset_id,
      asset_name: sql<string | null>`coalesce(${assets.asset_name}, ${deviceInstallations.asset_name})`,
      installed_at: deviceInstallations.installed_at,
      removed_at: deviceInstallations.removed_at,
      installed_by: by,
      removed_by: rb,
      note: deviceInstallations.note,
      removal_note: deviceInstallations.removal_note,
    })
    .from(deviceInstallations)
    .innerJoin(devices, eq(devices.id, deviceInstallations.device_id))
    .leftJoin(assets, eq(assets.id, deviceInstallations.asset_id))
    .where(where)
    .orderBy(sql`${deviceInstallations.installed_at} desc`, sql`${deviceInstallations.id} desc`);
}

const NOT_YOURS = { error: "only org owners/admins and the owning team's leads can edit this asset" };
async function assetOwner(id: string, access: Access) {
  const [row] = await db.select({ team_id: assets.team_id }).from(assets).where(and(eq(assets.id, id), inOrg(assets.organization_id, access)));
  return row;
}

// Which LoRaWAN network server each device / gateway is on (the D30/D53 mirror's link), so the
// Devices app can filter by it: provider = chirpstackv4 | thingpark, null = none.
async function withNetworkServer<T extends { id: string }>(rows: T[]) {
  type Link = { provider: string; name: string };
  const links = rows.length
    ? ((await db
        .execute(
          sql`select x.registry_device_id as id, s.provider, s.name from (
                select registry_device_id, server_id from lns.devices where registry_device_id is not null
                union all select registry_device_id, server_id from lns.gateways where registry_device_id is not null) x
              join lns.servers s on s.id = x.server_id`,
        )
        .catch(() => [])) as unknown as (Link & { id: string })[])
    : [];
  // A gateway on two servers (one offline) keeps the first link; good enough for a filter tag.
  const by = new Map<string, Link>();
  for (const l of links) if (!by.has(l.id)) by.set(l.id, { provider: l.provider, name: l.name });
  return rows.map((r) => ({ ...r, network_server: by.get(r.id) ?? null }));
}

export const registry = new Elysia()
  // ── assets ──────────────────────────────────────────────────────────────────────────────
  .get("/api/registry/v0.1/assets", async ({ request, set }) => {
    const access = await registryAccess(request, set, true);
    if ("error" in access) return access;
    return db.select().from(assets).where(inOrg(assets.organization_id, access));
  })
  // What the caller may edit, for the Assets table: every team of the org (owner picker) and the
  // ones this user leads.
  .get("/api/registry/v0.1/assets/rights", async ({ request, set }) => {
    const access = await registryAccess(request, set);
    if ("error" in access) return access;
    const r = await teamRights(access);
    const teams = access.kind === "user" ? await db.select({ id: projects.id, slug: projects.slug, name: projects.displayName }).from(projects).where(eq(projects.organizationId, access.orgId)) : [];
    return { orgAdmin: r.orgAdmin, lead: [...r.lead], teams: teams.map((t) => ({ id: t.id, slug: t.slug, name: t.name.pt ?? t.name.en ?? t.slug })) };
  })
  .get(
    "/api/registry/v0.1/assets/:id",
    async ({ params, request, set }) => {
      const access = await registryAccess(request, set);
      if ("error" in access) return access;
      const [row] = await db.select().from(assets).where(and(eq(assets.id, params.id), inOrg(assets.organization_id, access)));
      if (!row) {
        set.status = 404;
        return { error: "asset not found" };
      }
      return row;
    },
    { params: idParam }
  )
  .post(
    "/api/registry/v0.1/assets",
    async ({ body, request, set }) => {
      const access = await registryAccess(request, set);
      if ("error" in access) return access;
      if (!ASSET_SLUG_PATTERN.test(body.asset_slug)) {
        set.status = 400;
        return { error: "asset_slug must be lowercase letters, digits, and hyphens only (e.g. 'pump-station-3')" };
      }
      const organization_id = await orgForCreate(access, body.organization_id);
      if (!organization_id) {
        set.status = 400;
        return NO_ORG;
      }
      if (!canEditTeamRow(await teamRights(access), body.team_id)) {
        set.status = 403;
        return { error: "only org owners/admins create org assets; team leads create their team's assets" };
      }
      // D93: this API registers equipment only (registerEquipment: its Inventory item comes with it); places are
      // created in Smart Buildings.
      try {
        const row = await db.transaction((tx) =>
          registerEquipment(tx, {
            orgId: organization_id,
            teamId: body.team_id ?? null,
            name: body.asset_name,
            type: body.asset_type ?? null,
            slug: body.asset_slug,
            coords: body.asset_coords ?? null,
            parentId: body.parent_asset_id ?? null,
            via: "registry",
            createdBy: "userId" in access ? (access.userId as string) : null,
          }),
        );
        set.status = 201;
        return row;
      } catch (err) {
        const f = placeFailure(err);
        if (f && pgErrorCode(err) !== "23505" && pgErrorCode(err) !== "23503") {
          set.status = f.status;
          return { error: f.error };
        }
        if (pgErrorCode(err) === "23505") {
          set.status = 409;
          return { error: `asset_slug "${body.asset_slug}" already exists` };
        }
        if (pgErrorCode(err) === "23503") {
          set.status = 400;
          return { error: "parent_asset_id or team_id does not reference an existing asset/team of this org" };
        }
        throw err;
      }
    },
    {
      body: t.Object({
        organization_id: t.Optional(t.Nullable(t.String())),
        team_id: t.Optional(t.Nullable(t.String({ format: "uuid" }))),
        asset_name: t.String(),
        asset_slug: t.String(),
        asset_type: t.Optional(t.Nullable(t.String())),
        asset_coords: t.Optional(t.Nullable(coordsSchema)),
        parent_asset_id: t.Optional(t.Nullable(t.String())),
      }),
    }
  )
  .patch(
    "/api/registry/v0.1/assets/:id",
    async ({ params, body, request, set }) => {
      const access = await registryAccess(request, set);
      if ("error" in access) return access;
      if (body.asset_slug !== undefined && !ASSET_SLUG_PATTERN.test(body.asset_slug)) {
        set.status = 400;
        return { error: "asset_slug must be lowercase letters, digits, and hyphens only" };
      }
      const current = await assetOwner(params.id, access);
      if (!current) {
        set.status = 404;
        return { error: "asset not found" };
      }
      const rights = await teamRights(access);
      if (!canEditTeamRow(rights, current.team_id) || (body.team_id !== undefined && !canEditTeamRow(rights, body.team_id))) {
        set.status = 403;
        return NOT_YOURS;
      }
      try {
        const [row] = await db
          .update(assets)
          .set({ ...body, updated_at: new Date() })
          .where(and(eq(assets.id, params.id), inOrg(assets.organization_id, access)))
          .returning();
        if (!row) {
          set.status = 404;
          return { error: "asset not found" };
        }
        return row;
      } catch (err) {
        if (pgErrorCode(err) === "23505") {
          set.status = 409;
          return { error: `asset_slug "${body.asset_slug}" already exists` };
        }
        if (pgErrorCode(err) === "23503") {
          set.status = 400;
          return { error: "parent_asset_id or team_id does not reference an existing asset/team of this org" };
        }
        throw err;
      }
    },
    {
      params: idParam,
      body: t.Object({
        asset_name: t.Optional(t.String()),
        asset_slug: t.Optional(t.String()),
        asset_type: t.Optional(t.Nullable(t.String({ maxLength: 60 }))),
        team_id: t.Optional(t.Nullable(t.String({ format: "uuid" }))),
        asset_coords: t.Optional(t.Nullable(coordsSchema)),
        parent_asset_id: t.Optional(t.Nullable(t.String())),
      }),
    }
  )
  .delete(
    "/api/registry/v0.1/assets/:id",
    async ({ params, request, set }) => {
      const access = await registryAccess(request, set);
      if ("error" in access) return access;
      const current = await assetOwner(params.id, access);
      if (!current) {
        set.status = 404;
        return { error: "asset not found" };
      }
      if (!canEditTeamRow(await teamRights(access), current.team_id)) {
        set.status = 403;
        return NOT_YOURS;
      }
      try {
        const [row] = await db.delete(assets).where(and(eq(assets.id, params.id), inOrg(assets.organization_id, access))).returning({ id: assets.id });
        if (!row) {
          set.status = 404;
          return { error: "asset not found" };
        }
        return row;
      } catch (err) {
        if (pgErrorCode(err) === "23503") {
          set.status = 409;
          return deleteFkError("asset", "devices, sensors, or child assets");
        }
        throw err;
      }
    },
    { params: idParam }
  )

  // ── devices ─────────────────────────────────────────────────────────────────────────────
  // The device catalog for the New device form: vendor -> model, and what the model decides --
  // connectivity (device_type), kind (end device / gateway), aircraft (Drones app), built-in sensors.
  .get("/api/registry/v0.1/device-models", async ({ request, set }) => {
    const access = await registryAccess(request, set);
    if ("error" in access) return access;
    const [models, sensorRows] = await Promise.all([
      db
        .select({ id: deviceModels.id, code: deviceModels.code, name: deviceModels.name, description: deviceModels.description, device_type: deviceModels.device_type, kind: deviceModels.kind, video: deviceModels.video, vendor_code: deviceVendors.code, vendor: deviceVendors.name })
        .from(deviceModels)
        .innerJoin(deviceVendors, eq(deviceVendors.id, deviceModels.vendor_id)),
      db.select({ model: deviceModelSensors.device_model_id, sensor_type: deviceModelSensors.sensor_type }).from(deviceModelSensors),
    ]);
    return models
      .map(({ id, ...m }) => ({ ...m, aircraft: isAircraftModel(m.code), sensors: sensorRows.filter((s) => s.model === id).map((s) => s.sensor_type) }))
      .sort((a, b) => a.vendor.localeCompare(b.vendor) || a.name.localeCompare(b.name));
  })
  .get("/api/registry/v0.1/devices", async ({ request, set }) => {
    const access = await registryAccess(request, set, true);
    if ("error" in access) return access;
    const rows = await db.select().from(devices).where(and(inOrg(devices.organization_id, access), await deviceVisible(access)));
    // D81: each device's inventory number (its inventory item), when it has one
    const codes = await inventoryCodes(access.kind === "user" ? access.orgId : null, rows.map((r) => r.id));
    return withNetworkServer(rows.map((r) => ({ ...r, inventory_code: codes.get(r.id) ?? null })));
  })
  // Last activity of every device the caller sees, and the newest value of each of its sensor types
  // (the Devices app's "Last activity" / "Last value" columns). Sources, freshest wins:
  //   nats    KV LAST, which the parser keeps for every decoded message (src/live/last.ts)
  //   influx  the newest stored reading of the last 7 days, for devices not on NATS yet or whose LAST
  //           entry is over 10 minutes old (D5)
  //   lns     the network server's last uplink/status (a LoRaWAN device heard but not decoded)
  .get("/api/registry/v0.1/activity", async ({ request, set }) => {
    const access = await registryAccess(request, set, true);
    if ("error" in access) return access;
    if (access.kind !== "user") return { devices: {}, values: {} };
    const rows = await db.select({ id: devices.id }).from(devices).where(and(inOrg(devices.organization_id, access), await deviceVisible(access)));
    const ids = rows.map((r) => r.id);
    type Seen = { t: number; source: "nats" | "influx" | "lns" };
    const seen: Record<string, Seen> = {};
    const values: Record<string, Record<string, { v: number; t: number }>> = {};
    const bump = (d: string, t: number, source: Seen["source"]) => {
      if (Number.isFinite(t) && (!seen[d] || seen[d]!.t < t)) seen[d] = { t, source };
    };
    const put = (d: string, type: string, v: number, t: number) => {
      const m = (values[d] ??= {});
      if (!m[type] || m[type]!.t < t) m[type] = { v, t };
    };
    const now = Date.now();
    const nats = await lastStatesOf(access.orgSlug, ids);
    for (const [d, st] of nats ?? []) {
      bump(d, st.t, "nats");
      for (const [type, x] of st.values) put(d, type, x.v, x.t);
    }
    // Devices not in LAST, or whose LAST entry is stale (the NATS path can lag the legacy MQTT one, D5):
    // also read their newest stored reading; the fresher of the two wins.
    const rest = ids.filter((d) => !nats?.has(d) || now - nats.get(d)!.t > 10 * 60_000);
    const [influx, radio] = await Promise.all([
      rest.length ? queryLatest(access.orgSlug, { deviceIds: rest, start: now - 7 * 86_400_000, end: now + 60_000 }).catch((err) => (console.warn("[registry] latest from InfluxDB failed:", (err as Error).message), [])) : [],
      ids.length
        ? Promise.all([
            db.select({ d: lnsDevices.registryDeviceId, t: lnsDevices.lastSeenAt }).from(lnsDevices).where(inArray(lnsDevices.registryDeviceId, ids)),
            db.select({ d: lnsGateways.registryDeviceId, t: lnsGateways.lastSeenAt }).from(lnsGateways).where(inArray(lnsGateways.registryDeviceId, ids)),
          ]).then(([a, b]) => [...a, ...b])
        : [],
    ]);
    for (const r of influx) {
      put(r.deviceId, r.sensorType, r.v, r.t);
      bump(r.deviceId, r.t, "influx");
    }
    for (const r of radio) if (r.d && r.t) bump(r.d, r.t.getTime(), "lns");
    return { devices: seen, values };
  })
  .get(
    "/api/registry/v0.1/devices/:id",
    async ({ params, request, set }) => {
      const access = await registryAccess(request, set);
      if ("error" in access) return access;
      const [row] = await db.select().from(devices).where(and(eq(devices.id, params.id), inOrg(devices.organization_id, access), await deviceVisible(access)));
      if (!row) {
        set.status = 404;
        return { error: "device not found" };
      }
      return row;
    },
    { params: idParam }
  )
  .post(
    "/api/registry/v0.1/devices",
    async ({ body, request, set }) => {
      const access = await registryAccess(request, set);
      if ("error" in access) return access;
      if (!DEVICE_TYPES.includes(body.device_type as (typeof DEVICE_TYPES)[number])) {
        set.status = 400;
        return { error: `device_type must be one of: ${DEVICE_TYPES.join(", ")}` };
      }
      const organization_id = await orgForCreate(access, body.organization_id);
      if (!organization_id) {
        set.status = 400;
        return NO_ORG;
      }
      const denied = teamChangeError(await teamRights(access), null, { team_id: body.team_id ?? null, visibility: body.visibility ?? "org" });
      if (denied) {
        set.status = 403;
        return { error: denied };
      }
      // D88: the one way in (catalog models only; the model decides type and kind; the plan limit)
      try {
        const row = await registerDevice(db, {
          orgId: organization_id,
          model: body.device_model,
          via: access.kind === "user" ? "devices" : "api",
          createdBy: access.kind === "user" ? access.userId : null,
          serial: body.serial_number,
          devEui: body.dev_eui,
          mac: body.mac_address,
          teamId: body.team_id,
          visibility: body.visibility,
          assetId: body.asset_id,
          catalogSensors: false, // the Devices form adds the sensors it ticked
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
      body: t.Object({
        organization_id: t.Optional(t.Nullable(t.String())),
        team_id: t.Optional(t.Nullable(t.String())),
        visibility: t.Optional(oneOf(VISIBILITIES)),
        device_model: t.String(),
        device_type: t.String(),
        serial_number: t.Optional(t.Nullable(t.String())),
        dev_eui: t.Optional(t.Nullable(t.String())),
        mac_address: t.Optional(t.Nullable(t.String())),
        asset_id: t.Optional(t.Nullable(t.String())),
      }),
    }
  )
  // D81: a device's inventory number -- the org's own number for that physical unit (typed or scanned from
  // the asset system's barcode). Links the inventory item that has it, or creates it; null unlinks.
  .put(
    "/api/registry/v0.1/devices/:id/inventory",
    async ({ params, body, request, set }) => {
      const access = await registryAccess(request, set);
      if ("error" in access) return access;
      if (access.kind !== "user") {
        set.status = 403;
        return { error: "users only" };
      }
      const [d] = await db
        .select({ team_id: devices.team_id })
        .from(devices)
        .where(and(eq(devices.id, params.id), inOrg(devices.organization_id, access), await deviceVisible(access)));
      if (!d) {
        set.status = 404;
        return { error: "device not found" };
      }
      if (!canEditTeamRow(await teamRights(access), d.team_id)) {
        set.status = 403;
        return NOT_YOURS;
      }
      const r = await setDeviceInventory(access.orgId, params.id, body.code, access.userId);
      if ("error" in r) {
        set.status = r.status;
        return { error: r.error };
      }
      return r;
    },
    { params: idParam, body: t.Object({ code: t.Nullable(t.String({ maxLength: 80 })) }) },
  )
  // D86: installation history. A device's installations (newest first) and an asset's (what measured it, when).
  .get(
    "/api/registry/v0.1/devices/:id/installations",
    async ({ params, request, set }) => {
      const access = await registryAccess(request, set, true);
      if ("error" in access) return access;
      const [d] = await db.select({ id: devices.id }).from(devices).where(and(eq(devices.id, params.id), inOrg(devices.organization_id, access), await deviceVisible(access)));
      if (!d) {
        set.status = 404;
        return { error: "device not found" };
      }
      return installationRows(eq(deviceInstallations.device_id, d.id));
    },
    { params: idParam, detail: { summary: "A device's installation history (D86)", tags: ["registry"] } },
  )
  .get(
    "/api/registry/v0.1/assets/:id/installations",
    async ({ params, request, set }) => {
      const access = await registryAccess(request, set, true);
      if ("error" in access) return access;
      const [a] = await db.select({ id: assets.id }).from(assets).where(and(eq(assets.id, params.id), inOrg(assets.organization_id, access)));
      if (!a) {
        set.status = 404;
        return { error: "asset not found" };
      }
      // devices restricted to another team stay hidden here too
      const visible = await deviceVisible(access);
      const ids = (await db.select({ id: devices.id }).from(devices).where(and(inOrg(devices.organization_id, access), visible))).map((r) => r.id);
      if (!ids.length) return [];
      return installationRows(and(eq(deviceInstallations.asset_id, a.id), inArray(deviceInstallations.device_id, ids))!);
    },
    { params: idParam, detail: { summary: "The devices an asset has had, and when (D86)", tags: ["registry"] } },
  )
  // Install, move or remove: asset_id = where it goes now (null = removed, back to stock). The database
  // closes the open installation and opens the next one (trigger on devices.asset_id); this route only adds
  // who and why. Same rights as editing the device.
  .put(
    "/api/registry/v0.1/devices/:id/installation",
    async ({ params, body, request, set }) => {
      const access = await registryAccess(request, set);
      if ("error" in access) return access;
      if (access.kind !== "user") {
        set.status = 403;
        return { error: "users only" };
      }
      const [d] = await db
        .select({ id: devices.id, team_id: devices.team_id, asset_id: devices.asset_id })
        .from(devices)
        .where(and(eq(devices.id, params.id), inOrg(devices.organization_id, access), await deviceVisible(access)));
      if (!d) {
        set.status = 404;
        return { error: "device not found" };
      }
      if (!canEditTeamRow(await teamRights(access), d.team_id)) {
        set.status = 403;
        return { error: "only org owners/admins and the device's team leads can install it" };
      }
      let mobileTarget = false;
      let target: { id: string; category: string | null; team_id: string | null } | null = null;
      if (body.asset_id) {
        const [a] = await db.select({ id: assets.id, mobile: assets.mobile, category: assets.category, team_id: assets.team_id }).from(assets).where(and(eq(assets.id, body.asset_id), eq(assets.organization_id, access.orgId)));
        if (!a) {
          set.status = 400;
          return { error: "place, point or equipment not found in this organization" };
        }
        mobileTarget = a.mobile;
        target = a;
      }
      // D94: install at a NEW measurement point inside the chosen place or equipment ("Water inlet - Bloco A")
      if (body.point && !target) return (set.status = 400), { error: "a new measurement point needs asset_id: the place or equipment it is in" };
      if (!body.point && (body.asset_id ?? null) === d.asset_id) return { ok: true, unchanged: true };
      try {
        await db.transaction(async (tx) => {
          let assetId = body.asset_id ?? null;
          if (body.point && target) assetId = (await registerPoint(tx, { orgId: access.orgId, name: body.point.name, type: body.point.type ?? null, parentId: target.id, teamId: target.team_id })).id;
          await tx.execute(sql`select set_config('zc8.install_by', ${access.userId}, true), set_config('zc8.install_note', ${body.note?.trim() || ""}, true)`);
          await tx.update(devices).set({ asset_id: assetId, updated_at: new Date() }).where(eq(devices.id, d.id));
          // D93: a tracker on a mobile asset (a vehicle) reports the vehicle's position: class vehicle (2-year retention),
          // unless the device already says otherwise
          if (mobileTarget && !body.point) await tx.update(devices).set({ data_class: "vehicle" }).where(and(eq(devices.id, d.id), isNull(devices.data_class)));
        });
      } catch (e) {
        const f = placeFailure(e);
        if (!f) throw e;
        return (set.status = f.status), { error: f.error };
      }
      return { ok: true };
    },
    {
      params: idParam,
      body: t.Object({
        asset_id: t.Nullable(t.String({ format: "uuid" })),
        note: t.Optional(t.String({ maxLength: 500 })),
        point: t.Optional(t.Object({ name: t.String({ minLength: 1, maxLength: 120 }), type: t.Optional(t.Nullable(t.String({ maxLength: 40 }))) })),
      }),
      detail: { summary: "Install, move or remove a device (D86)", tags: ["registry"] },
    },
  )
  // D94: a measurement point -- what is measured and where -- in a place or in equipment (a panel). Same right as
  // editing that place/equipment's team rows. Usually made while installing a meter (PUT .../installation, point).
  .post(
    "/api/registry/v0.1/points",
    async ({ body, request, set }) => {
      const access = await registryAccess(request, set);
      if ("error" in access) return access;
      if (access.kind !== "user") return (set.status = 403), { error: "users only" };
      const [p] = await db.select({ id: assets.id, team_id: assets.team_id }).from(assets).where(and(eq(assets.id, body.parent_id), eq(assets.organization_id, access.orgId)));
      if (!p) return (set.status = 400), { error: "place or equipment not found in this organization" };
      if (!canEditTeamRow(await teamRights(access), p.team_id)) return (set.status = 403), NOT_YOURS;
      try {
        const row = await db.transaction((tx) => registerPoint(tx, { orgId: access.orgId, name: body.name, type: body.type ?? null, parentId: p.id, teamId: p.team_id, coords: body.coords ?? null }));
        set.status = 201;
        return row;
      } catch (e) {
        const f = placeFailure(e);
        if (!f) throw e;
        return (set.status = f.status), { error: f.error };
      }
    },
    {
      body: t.Object({ name: t.String({ minLength: 1, maxLength: 120 }), parent_id: t.String({ format: "uuid" }), type: t.Optional(t.Nullable(t.String({ maxLength: 40 }))), coords: t.Optional(t.Nullable(coordsSchema)) }),
      detail: { summary: "Create a measurement point (D94)", tags: ["registry"] },
    },
  )
  // D93: where a device or an asset is -- followed, never typed: device -> asset -> place tree (+ GPS for mobile assets).
  .get(
    "/api/registry/v0.1/devices/:id/location",
    async ({ params, request, set }) => {
      const access = await registryAccess(request, set, true);
      if ("error" in access) return access;
      if (access.kind !== "user") return (set.status = 403), { error: "users only" };
      const [d] = await db.select({ id: devices.id }).from(devices).where(and(eq(devices.id, params.id), inOrg(devices.organization_id, access), await deviceVisible(access)));
      if (!d) return (set.status = 404), { error: "device not found" };
      return locateDevice(access.orgId, access.orgSlug, d.id);
    },
    { params: idParam, detail: { summary: "Where a device is: its asset, place path, GPS (D93)", tags: ["registry"] } },
  )
  .get(
    "/api/registry/v0.1/assets/:id/location",
    async ({ params, request, set }) => {
      const access = await registryAccess(request, set, true);
      if ("error" in access) return access;
      if (access.kind !== "user") return (set.status = 403), { error: "users only" };
      const loc = await locateAsset(access.orgId, access.orgSlug, params.id);
      if (!loc) return (set.status = 404), { error: "asset not found" };
      return loc;
    },
    { params: idParam, detail: { summary: "Where an asset is: place path, GPS for mobile assets (D93)", tags: ["registry"] } },
  )
  .get(
    "/api/registry/v0.1/assets/:id/placements",
    async ({ params, request, set }) => {
      const access = await registryAccess(request, set, true);
      if ("error" in access) return access;
      const [a] = await db.select({ id: assets.id }).from(assets).where(and(eq(assets.id, params.id), inOrg(assets.organization_id, access)));
      if (!a) return (set.status = 404), { error: "asset not found" };
      const by = sql<string | null>`(select ${user.name} from ${user} where ${user.id} = ${assetPlacements.placed_by})`;
      return db
        .select({ id: assetPlacements.id, place_id: assetPlacements.place_id, place_name: assetPlacements.place_name, placed_at: assetPlacements.placed_at, removed_at: assetPlacements.removed_at, placed_by: by, note: assetPlacements.note, removal_note: assetPlacements.removal_note })
        .from(assetPlacements)
        .where(eq(assetPlacements.asset_id, a.id))
        .orderBy(desc(assetPlacements.placed_at));
    },
    { params: idParam, detail: { summary: "Where an equipment asset has stood, and when (D93)", tags: ["registry"] } },
  )
  // Move equipment (the database closes the open placement and opens the next; this route adds who and why), or put a
  // measurement point where it really is (points keep no placement history: they don't move, they get corrected).
  .put(
    "/api/registry/v0.1/assets/:id/placement",
    async ({ params, body, request, set }) => {
      const access = await registryAccess(request, set);
      if ("error" in access) return access;
      if (access.kind !== "user") return (set.status = 403), { error: "users only" };
      const [a] = await db.select({ id: assets.id, category: assets.category, team_id: assets.team_id, parent: assets.parent_asset_id }).from(assets).where(and(eq(assets.id, params.id), eq(assets.organization_id, access.orgId)));
      if (!a) return (set.status = 404), { error: "asset not found" };
      if (a.category !== "equipment" && a.category !== "point") return (set.status = 400), { error: "only equipment and measurement points move here; places are arranged in Smart Buildings" };
      if (!canEditTeamRow(await teamRights(access), a.team_id)) return (set.status = 403), { error: "only org owners/admins and the asset's team leads can move it" };
      if ((body.parent_id ?? null) === a.parent) return { ok: true, unchanged: true };
      try {
        await db.transaction(async (tx) => {
          await tx.execute(sql`select set_config('zc8.place_by', ${access.userId}, true), set_config('zc8.place_note', ${body.note?.trim() || ""}, true)`);
          await tx.update(assets).set({ parent_asset_id: body.parent_id ?? null, updated_at: new Date() }).where(eq(assets.id, a.id));
        });
      } catch (e) {
        const f = placeFailure(e);
        if (!f) throw e;
        return (set.status = f.status), { error: f.error };
      }
      return { ok: true };
    },
    { params: idParam, body: t.Object({ parent_id: t.Nullable(t.String({ format: "uuid" })), note: t.Optional(t.String({ maxLength: 500 })) }), detail: { summary: "Move equipment (D93)", tags: ["registry"] } },
  )
  // Classify an asset made before D93 (category null): a place (kind), a measurement point (what it measures; must be
  // in a place or equipment -- D94) or equipment (type, mobile). Org owners/admins.
  .patch(
    "/api/registry/v0.1/assets/:id/classify",
    async ({ params, body, request, set }) => {
      const access = await registryAccess(request, set);
      if ("error" in access) return access;
      if (access.kind !== "user") return (set.status = 403), { error: "users only" };
      if (!(await teamRights(access)).orgAdmin) return (set.status = 403), { error: "only org owners/admins classify assets" };
      const [a] = await db.select().from(assets).where(and(eq(assets.id, params.id), eq(assets.organization_id, access.orgId)));
      if (!a) return (set.status = 404), { error: "asset not found" };
      if (a.category !== null) return (set.status = 409), { error: `already a ${a.category}` };
      let type = body.type?.trim().toLowerCase().replace(/\s+/g, "_") || null;
      if (body.category === "place") {
        if (!type || !(PLACE_KINDS as readonly string[]).includes(type)) return (set.status = 400), { error: `a place needs its kind: ${PLACE_KINDS.join(", ")}` };
        const [p] = a.parent_asset_id ? await db.select({ category: assets.category, type: assets.asset_type }).from(assets).where(eq(assets.id, a.parent_asset_id)) : [null];
        const bad = placeParentProblem(type as PlaceKind, p ?? null);
        if (bad) return (set.status = 400), { error: bad };
      } else if (type && (PLACE_KINDS as readonly string[]).includes(type)) return (set.status = 400), { error: `"${type}" is a place kind` };
      if (body.category === "point" && !a.parent_asset_id) return (set.status = 400), { error: "a measurement point must be in a place or in equipment: move it there first" };
      try {
        await db.transaction(async (tx) => {
          await tx.execute(sql`select set_config('zc8.place_by', ${access.userId}, true), set_config('zc8.place_note', 'classified', true)`);
          await tx
            .update(assets)
            .set({ category: body.category, asset_type: type ?? a.asset_type, mobile: body.category === "equipment" ? !!body.mobile : false, ...(body.name ? { asset_name: body.name.trim() } : {}), updated_at: new Date() })
            .where(eq(assets.id, a.id));
        });
      } catch (e) {
        const f = placeFailure(e);
        if (!f) throw e;
        return (set.status = f.status), { error: f.error };
      }
      return { ok: true };
    },
    {
      params: idParam,
      body: t.Object({ category: oneOf(["place", "point", "equipment"]), type: t.Optional(t.String({ maxLength: 60 })), mobile: t.Optional(t.Boolean()), name: t.Optional(t.String({ minLength: 1, maxLength: 120 })) }),
      detail: { summary: "Classify an asset as a place, a measurement point or equipment (D93/D94)", tags: ["registry"] },
    },
  )
  // Attaching/detaching a device to/from an asset is just this: set or null out asset_id. Same
  // route the "attach from a device list" UI flow uses, not a separate attach/detach endpoint.
  .patch(
    "/api/registry/v0.1/devices/:id",
    async ({ params, body, request, set }) => {
      const access = await registryAccess(request, set);
      if ("error" in access) return access;
      if (body.device_type !== undefined && !DEVICE_TYPES.includes(body.device_type as (typeof DEVICE_TYPES)[number])) {
        set.status = 400;
        return { error: `device_type must be one of: ${DEVICE_TYPES.join(", ")}` };
      }
      const [current] = await db
        .select({ team_id: devices.team_id, visibility: devices.visibility })
        .from(devices)
        .where(and(eq(devices.id, params.id), inOrg(devices.organization_id, access), await deviceVisible(access)));
      if (!current) {
        set.status = 404;
        return { error: "device not found" };
      }
      if (body.team_id !== undefined || body.visibility !== undefined) {
        const denied = teamChangeError(await teamRights(access), current, { team_id: body.team_id, visibility: body.visibility });
        if (denied) {
          set.status = 403;
          return { error: denied };
        }
      }
      // Mounting a device on an asset changes that asset (D35): same right as editing it.
      if (body.asset_id) {
        const target = await assetOwner(body.asset_id, access);
        if (target && !canEditTeamRow(await teamRights(access), target.team_id)) {
          set.status = 403;
          return NOT_YOURS;
        }
      }
      try {
        const [row] = await db
          .update(devices)
          .set({ ...body, updated_at: new Date() })
          .where(and(eq(devices.id, params.id), inOrg(devices.organization_id, access)))
          .returning();
        if (!row) {
          set.status = 404;
          return { error: "device not found" };
        }
        return row;
      } catch (err) {
        if (pgErrorCode(err) === "23503") {
          set.status = 400;
          return { error: "asset_id does not reference an existing asset" };
        }
        throw err;
      }
    },
    {
      params: idParam,
      body: t.Object({
        team_id: t.Optional(t.Nullable(t.String())),
        visibility: t.Optional(oneOf(VISIBILITIES)),
        device_model: t.Optional(t.String()),
        device_type: t.Optional(t.String()),
        serial_number: t.Optional(t.Nullable(t.String())),
        dev_eui: t.Optional(t.Nullable(t.String())),
        mac_address: t.Optional(t.Nullable(t.String())),
        allow: t.Optional(t.Boolean()),
        asset_id: t.Optional(t.Nullable(t.String())),
      }),
    }
  )
  // Cascades to this device's sensors and device_buses (and so modbus_channels) —
  // schema.ts's ON DELETE CASCADE, confirmed deliberately acceptable: these are config
  // rows, not historical telemetry, and InfluxDB3 itself is untouched either way.
  .delete(
    "/api/registry/v0.1/devices/:id",
    async ({ params, request, set }) => {
      const access = await registryAccess(request, set);
      if ("error" in access) return access;
      const [row] = await db.delete(devices).where(and(eq(devices.id, params.id), inOrg(devices.organization_id, access))).returning({ id: devices.id });
      if (!row) {
        set.status = 404;
        return { error: "device not found" };
      }
      return row;
    },
    { params: idParam }
  )

  // ── sensors ─────────────────────────────────────────────────────────────────────────────
  .get("/api/registry/v0.1/sensors", async ({ request, set }) => {
    const access = await registryAccess(request, set, true);
    if ("error" in access) return access;
    const visible = await deviceVisible(access);
    if (!visible) return db.select().from(sensors).where(inOrg(sensors.organization_id, access));
    // Sensors of devices restricted to other teams stay hidden with their devices (D43).
    return db
      .select({ s: sensors })
      .from(sensors)
      .innerJoin(devices, eq(devices.id, sensors.device_id))
      .where(and(inOrg(sensors.organization_id, access), visible))
      .then((rows) => rows.map((r) => r.s));
  })
  .get(
    "/api/registry/v0.1/sensors/:id",
    async ({ params, request, set }) => {
      const access = await registryAccess(request, set);
      if ("error" in access) return access;
      const [row] = await db.select().from(sensors).where(and(eq(sensors.id, params.id), inOrg(sensors.organization_id, access)));
      if (!row) {
        set.status = 404;
        return { error: "sensor not found" };
      }
      return row;
    },
    { params: idParam }
  )
  .post(
    "/api/registry/v0.1/sensors",
    async ({ body, request, set }) => {
      const access = await registryAccess(request, set);
      if ("error" in access) return access;
      const [device] = await db
        .select({ organization_id: devices.organization_id })
        .from(devices)
        .where(and(eq(devices.id, body.device_id), inOrg(devices.organization_id, access)));
      if (!device) {
        set.status = 400;
        return { error: "device_id does not reference an existing device" };
      }
      try {
        const [row] = await db
          .insert(sensors)
          .values({ ...body, organization_id: device.organization_id })
          .returning();
        set.status = 201;
        return row;
      } catch (err) {
        if (pgErrorCode(err) === "23503") {
          set.status = 400;
          return { error: "device_id, asset_id or sensor_type does not reference an existing row (sensor_type must be one of the decoder vocabulary: public.sensor_types)" };
        }
        throw err;
      }
    },
    {
      body: t.Object({
        sensor_type: t.String(),
        device_id: t.String(),
        device_index: t.Optional(t.Nullable(t.Number())),
        sensor_name: t.Optional(t.Nullable(t.String())),
        // Mirrors devices.allow (registry flag; services/parser doesn't read it). Defaults true at the DB level if omitted.
        allow: t.Optional(t.Boolean()),
        // Override only — leave unset to inherit the sensor's device's own asset. See
        // src/db/schema.ts's comment on sensors.asset_id for the bus-listening-device rationale.
        asset_id: t.Optional(t.Nullable(t.String())),
      }),
    }
  )
  .patch(
    "/api/registry/v0.1/sensors/:id",
    async ({ params, body, request, set }) => {
      const access = await registryAccess(request, set);
      if ("error" in access) return access;
      try {
        const [row] = await db
          .update(sensors)
          // Switched on/off by hand: no longer zc8's automatic state (D62).
          .set({ ...body, ...(body.allow !== undefined ? { inactive_reason: null } : {}), updated_at: new Date() })
          .where(and(eq(sensors.id, params.id), inOrg(sensors.organization_id, access)))
          .returning();
        if (!row) {
          set.status = 404;
          return { error: "sensor not found" };
        }
        return row;
      } catch (err) {
        if (pgErrorCode(err) === "23503") {
          set.status = 400;
          return { error: "device_id, asset_id or sensor_type does not reference an existing row (sensor_type must be one of the decoder vocabulary: public.sensor_types)" };
        }
        throw err;
      }
    },
    {
      params: idParam,
      body: t.Object({
        sensor_type: t.Optional(t.String()),
        device_id: t.Optional(t.String()),
        device_index: t.Optional(t.Nullable(t.Number())),
        sensor_name: t.Optional(t.Nullable(t.String())),
        allow: t.Optional(t.Boolean()),
        // Explicit null clears the override (back to inheriting the device's asset) — distinct
        // from omitting the field entirely, which leaves whatever was already set untouched.
        asset_id: t.Optional(t.Nullable(t.String())),
      }),
    }
  )
  // Cascades to this sensor's modbus_channel mapping, if any — same reasoning as the
  // device DELETE above.
  .delete(
    "/api/registry/v0.1/sensors/:id",
    async ({ params, request, set }) => {
      const access = await registryAccess(request, set);
      if ("error" in access) return access;
      const [row] = await db.delete(sensors).where(and(eq(sensors.id, params.id), inOrg(sensors.organization_id, access))).returning({ id: sensors.id });
      if (!row) {
        set.status = 404;
        return { error: "sensor not found" };
      }
      return row;
    },
    { params: idParam }
  )

  // ── modbus channels ─────────────────────────────────────────────────────────────────────
  // Flat, joined view — callers think in terms of "device X, channel Y, slave Z", not the
  // device_buses indirection underneath (see src/db/schema.ts for why that table exists).
  .get("/api/registry/v0.1/modbus-channels", async ({ request, set }) => {
    const access = await registryAccess(request, set);
    if ("error" in access) return access;
    return db
      .select({
        id: modbusChannels.id,
        device_id: deviceBuses.device_id,
        bus_type: deviceBuses.bus_type,
        sensor_id: modbusChannels.sensor_id,
        modbus_channel: modbusChannels.modbus_channel,
        modbus_slave_id: modbusChannels.modbus_slave_id,
      })
      .from(modbusChannels)
      .innerJoin(deviceBuses, eq(modbusChannels.device_bus_id, deviceBuses.id))
      .innerJoin(devices, eq(devices.id, deviceBuses.device_id))
      .where(inOrg(devices.organization_id, access));
  })
  .post(
    "/api/registry/v0.1/modbus-channels",
    async ({ body, request, set }) => {
      const access = await registryAccess(request, set);
      if ("error" in access) return access;
      const bus_type = body.bus_type ?? "modbus_rs485";
      // Channels/buses have no organization_id of their own -- they inherit the device's. Both
      // ends must be in the caller's org, and the sensor must actually belong to that device.
      const [sensor] = await db
        .select({ id: sensors.id })
        .from(sensors)
        .innerJoin(devices, eq(devices.id, sensors.device_id))
        .where(and(eq(sensors.id, body.sensor_id), eq(sensors.device_id, body.device_id), inOrg(devices.organization_id, access)));
      if (!sensor) {
        set.status = 400;
        return { error: "sensor_id does not reference an existing sensor on device_id" };
      }
      try {
        // Reuse this device's existing bus of the same type if one exists — a device can have
        // more than one bus (e.g. RS485 + RS232), but not two rows for the *same* bus.
        let [bus] = await db
          .select({ id: deviceBuses.id })
          .from(deviceBuses)
          .where(and(eq(deviceBuses.device_id, body.device_id), eq(deviceBuses.bus_type, bus_type)));
        if (!bus) {
          [bus] = await db.insert(deviceBuses).values({ device_id: body.device_id, bus_type }).returning({ id: deviceBuses.id });
        }
        const [row] = await db
          .insert(modbusChannels)
          .values({
            device_bus_id: bus.id,
            sensor_id: body.sensor_id,
            modbus_channel: body.modbus_channel,
            modbus_slave_id: body.modbus_slave_id,
          })
          .returning();
        set.status = 201;
        return row;
      } catch (err) {
        if (pgErrorCode(err) === "23505") {
          set.status = 409;
          return { error: "this sensor already has a channel mapping, or this channel/slave combination is already used on this bus" };
        }
        if (pgErrorCode(err) === "23503") {
          set.status = 400;
          return { error: "device_id or sensor_id does not reference an existing row" };
        }
        throw err;
      }
    },
    {
      body: t.Object({
        device_id: t.String(),
        bus_type: t.Optional(t.String()),
        sensor_id: t.String(),
        modbus_channel: t.Number(),
        modbus_slave_id: t.Number(),
      }),
    }
  )
  .patch(
    "/api/registry/v0.1/modbus-channels/:id",
    async ({ params, body, request, set }) => {
      const access = await registryAccess(request, set);
      if ("error" in access) return access;
      try {
        const [row] = await db
          .update(modbusChannels)
          .set({ ...body, updated_at: new Date() })
          .where(and(eq(modbusChannels.id, params.id), channelInOrg(access)))
          .returning();
        if (!row) {
          set.status = 404;
          return { error: "modbus channel not found" };
        }
        return row;
      } catch (err) {
        if (pgErrorCode(err) === "23505") {
          set.status = 409;
          return { error: "this channel/slave combination is already used on this bus" };
        }
        throw err;
      }
    },
    {
      params: idParam,
      body: t.Object({
        modbus_channel: t.Optional(t.Number()),
        modbus_slave_id: t.Optional(t.Number()),
      }),
    }
  )
  .delete(
    "/api/registry/v0.1/modbus-channels/:id",
    async ({ params, request, set }) => {
      const access = await registryAccess(request, set);
      if ("error" in access) return access;
      const [row] = await db
        .delete(modbusChannels)
        .where(and(eq(modbusChannels.id, params.id), channelInOrg(access)))
        .returning({ id: modbusChannels.id });
      if (!row) {
        set.status = 404;
        return { error: "modbus channel not found" };
      }
      return row;
    },
    { params: idParam }
  );
