// Smart Buildings API (DECISIONS.md D40, D93, D94; src/db/buildings/schema.ts) -- an org app. It owns the PLACE tree
// (site > building > floor > room / zone, outdoor areas); a SPACE is a place people use (room, zone, area).
//
//   GET    /api/orgs/:org/buildings                          place tree, their devices, plans, rights
//   GET    /api/orgs/:org/buildings/live                     latest readings of the places' devices
//   GET    /api/orgs/:org/buildings/history?place&type&hours one metric's series for one place's devices
//   GET    /api/orgs/:org/buildings/devices?q=               org devices to mount (editors)
//   POST   /api/orgs/:org/buildings/places                   { kind, name, parentId?, teamId?, level?, areaM2?, capacity?, use?, coords?, boundary? }
//   PATCH  /api/orgs/:org/buildings/places/:id               same fields + shape, sort, booking
//   DELETE /api/orgs/:org/buildings/places/:id               only when empty (nothing inside, no devices)
//   PUT    /api/orgs/:org/buildings/places/:id/devices       { deviceIds }  the devices installed directly in it
//   PUT    /api/orgs/:org/buildings/plans/:id?w=&h=          raw image body (png/jpeg/webp/svg, <= 15 MB)
//   PUT    /api/orgs/:org/buildings/plans/:id/source?name=   raw original (the PDF the image was rendered from)
//   GET    /api/orgs/:org/buildings/plans/:id/image|source
//   DELETE /api/orgs/:org/buildings/plans/:id
//   PUT    /api/orgs/:org/buildings/plans/:id/layout         { devices: [{id, x, y} | {id, remove}], rooms: [{id, shape}] }
//   GET    /api/orgs/:org/map/buildings                      the sensor map's Buildings layer (maps app)
//   GET    /api/orgs/:org/map/outlines                       sites', buildings' and areas' outlines (maps app, D94)
//
// Rights (D35 + D42, src/buildings/access.ts): everyone who may open the app sees every place
// (campus infrastructure). A place is edited by org owners/admins, the leads of its owning team
// (assets.team_id), or the members of an "admin" manager team covering it. Mounting a device also
// needs the right to edit that device's team (managers: org-owned devices and their own teams').
// Rooms, computers and bookings: src/routes/buildings-rooms.ts.
import { createHash } from "node:crypto";
import { Elysia, t } from "elysia";
import { and, asc, eq, ilike, inArray, or } from "drizzle-orm";
import { BUILDING_METRICS, BUILDING_SENSOR_TYPES, deviceMetric, rollup } from "@zc8/types";
import { db, ownerDb } from "../db/client";
import { team } from "../db/auth/schema";
import { projects } from "../db/projects/schema";
import { assets, devices, MAPPED_PLACE_KINDS, PLACE_KINDS, sensors, type GeoPolygon } from "../db/schema";
import { normalizeBoundary, PlaceError, placeParentProblem, registerPlace } from "../places/register";
import { BOOKING_MODES, placeDetails, placements, plans, SPACE_KINDS, SPACE_USES, type PlaceKind, type Rect } from "../db/buildings/schema";
import { isDenied, resolveAccess, type Access } from "../access/guard";
import { canEditTeamRow, teamRights, type TeamRights } from "../access/team-rights";
import { chain, managerRows, manages, managesAny, type Mgr } from "../buildings/access";
import { latestValues } from "../energy/overview";
import { readSeries } from "../data/series";
import { sniffImage } from "./site";
import { oneOf } from "../lib/one-of";

type Set = { status?: number | string };
// Rooms people teach or meet in take booking requests from the start (D42); the rest stay off.
const BOOKABLE_USES = new Set(["classroom", "lab", "meeting", "auditorium"]);
const PLAN_MAX = 15 * 1024 * 1024;
const SOURCE_MAX = 30 * 1024 * 1024;
const PLAN_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/svg+xml"]);

async function access(request: Request, set: Set, org: string, apps: string[] = ["buildings"]) {
  const a = await resolveAccess(request, apps as never, { orgParam: "org" }, { org });
  if (isDenied(a)) {
    set.status = a.status;
    return { error: a.error } as const;
  }
  if (a.kind !== "user") {
    set.status = 400;
    return { error: "per user/org" } as const;
  }
  const rights = await teamRights(a as Access);
  const mgr = await managerRows(a.orgId, rights.member);
  let parents: Map<string, string | null> | null = null;
  const ctx: Ctx = {
    a: a as Ctx["a"],
    rights,
    mgr,
    orgAdmin: rights.orgAdmin,
    // The place's ancestor chain (self first), loaded once per request.
    chainOf: async (id: string) => {
      parents ??= new Map((await db.select({ id: assets.id, p: assets.parent_asset_id }).from(assets).where(eq(assets.organization_id, a.orgId))).map((r) => [r.id, r.p]));
      return chain(parents, id);
    },
  };
  return ctx;
}
export type Ctx = { a: Extract<Access, { kind: "user" }>; rights: TeamRights; mgr: Mgr[]; orgAdmin: boolean; chainOf: (id: string) => Promise<string[]> };
export { access as buildingsAccess };

// May edit this place: its team's leads (D35) or a manager team covering it (D42).
export async function canEditPlace(ctx: Ctx, asset: { id: string; team_id: string | null }) {
  return canEditTeamRow(ctx.rights, asset.team_id) || manages(ctx, await ctx.chainOf(asset.id), "admin");
}
// May move this device: its team's leads, or admin managers for org-owned devices and their own teams'.
const canMoveDevice = (ctx: Ctx, team: string | null) => canEditTeamRow(ctx.rights, team) || (managesAny(ctx, "admin") && (team === null || ctx.rights.member.has(team)));

const label = (d: { serial_number: string | null; dev_eui: string | null; mac_address: string | null; id: string }) => d.serial_number ?? d.dev_eui ?? d.mac_address ?? d.id.slice(0, 8);
const slugify = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48) || "place";

async function placeRows(orgId: string) {
  return db
    .select({ asset: assets, details: placeDetails })
    .from(assets)
    .leftJoin(placeDetails, eq(placeDetails.assetId, assets.id))
    .where(and(eq(assets.organization_id, orgId), eq(assets.category, "place")))
    .orderBy(asc(placeDetails.level), asc(placeDetails.sort), asc(assets.asset_name));
}

async function onePlace(orgId: string, id: string) {
  const [row] = await db
    .select({ asset: assets, details: placeDetails })
    .from(assets)
    .leftJoin(placeDetails, eq(placeDetails.assetId, assets.id))
    .where(and(eq(assets.organization_id, orgId), eq(assets.id, id), eq(assets.category, "place")));
  return row;
}

// D94: devices count for the place they are in -- installed directly, or at a measurement point / on equipment inside
// it. Returns device asset id -> { place, via } (via = the point or equipment's name; null when direct).
async function insidePlaces(orgId: string, placeIds: ReadonlySet<string>) {
  const rows = await db
    .select({ id: assets.id, name: assets.asset_name, ancestors: assets.ancestors })
    .from(assets)
    .where(and(eq(assets.organization_id, orgId), inArray(assets.category, ["point", "equipment"])));
  const out = new Map<string, { place: string; via: string | null }>();
  for (const id of placeIds) out.set(id, { place: id, via: null });
  for (const r of rows) {
    const place = [...r.ancestors].reverse().find((a) => placeIds.has(a));
    if (place) out.set(r.id, { place, via: r.name });
  }
  return out;
}

const planUrl = (org: string, assetId: string, sha: string) => `/api/orgs/${org}/buildings/plans/${assetId}/image?v=${sha.slice(0, 12)}`;

async function snapshot(ctx: Ctx) {
  const { a, rights } = ctx;
  const rows = await placeRows(a.orgId);
  const parentOf = new Map(rows.map((r) => [r.asset.id, r.asset.parent_asset_id]));
  const ids = rows.map((r) => r.asset.id);
  const inside = await insidePlaces(a.orgId, new Set(ids));
  const [devRows, planRows, teamRows] = await Promise.all([
    inside.size ? db.select().from(devices).where(and(eq(devices.organization_id, a.orgId), inArray(devices.asset_id, [...inside.keys()]))) : [],
    ids.length
      ? db
          .select({ assetId: plans.assetId, width: plans.width, height: plans.height, sha: plans.sha, sourceName: plans.sourceName, sourceMime: plans.sourceMime, bytes: plans.bytes, updatedAt: plans.updatedAt })
          .from(plans)
          .where(eq(plans.organizationId, a.orgId))
      : [],
    ownerDb.select({ id: projects.id, slug: projects.slug, name: team.name }).from(projects).innerJoin(team, eq(team.id, projects.id)).where(eq(projects.organizationId, a.orgId)).orderBy(team.name),
  ]);
  const devIds = devRows.map((d) => d.id);
  const [sensorRows, placementRows] = await Promise.all([
    devIds.length ? db.select({ deviceId: sensors.device_id, type: sensors.sensor_type }).from(sensors).where(and(inArray(sensors.device_id, devIds), eq(sensors.allow, true))) : [],
    devIds.length ? db.select().from(placements).where(inArray(placements.deviceId, devIds)) : [],
  ]);
  return {
    canCreate: rights.orgAdmin || rights.lead.size > 0 || ctx.mgr.some((m) => m.role === "admin" && m.scopeId === null),
    orgAdmin: rights.orgAdmin,
    // D42: what this caller runs (drives the management UI; the API checks every write itself).
    manager: { admin: managesAny(ctx, "admin"), bookings: managesAny(ctx, "bookings") },
    leadTeams: [...rights.lead],
    teams: teamRows,
    places: rows.map(({ asset: s, details: x }) => ({
      id: s.id,
      kind: s.asset_type as PlaceKind,
      name: s.asset_name,
      slug: s.asset_slug,
      parentId: s.parent_asset_id && ids.includes(s.parent_asset_id) ? s.parent_asset_id : null,
      teamId: s.team_id,
      coords: (s.asset_coords as { latitude: number; longitude: number } | null) ?? null,
      boundary: (s.boundary as GeoPolygon | null) ?? null,
      // D94: a place people use (room, zone, area): use, capacity, booking, access
      space: (SPACE_KINDS as readonly string[]).includes(s.asset_type ?? ""),
      level: x?.level ?? null,
      areaM2: x?.areaM2 ?? null,
      capacity: x?.capacity ?? null,
      use: x?.use ?? null,
      shape: x?.shape ?? null,
      sort: x?.sort ?? 0,
      booking: x?.booking ?? "off",
      canEdit: canEditTeamRow(rights, s.team_id) || manages(ctx, chain(parentOf, s.id), "admin"),
      canManageBookings: manages(ctx, chain(parentOf, s.id), "bookings"),
    })),
    devices: devRows.map((d) => {
      const p = placementRows.find((r) => r.deviceId === d.id);
      return {
        id: d.id,
        label: label(d),
        model: d.device_model,
        // the place it is in; via = the measurement point or equipment inside that place it is installed at (D94)
        assetId: inside.get(d.asset_id!)?.place ?? d.asset_id!,
        via: inside.get(d.asset_id!)?.via ?? null,
        teamId: d.team_id,
        allow: d.allow,
        sensorTypes: [...new Set(sensorRows.filter((s) => s.deviceId === d.id).map((s) => s.type))].sort(),
        placement: p ? { planId: p.planAssetId, x: p.x, y: p.y } : null,
        canMove: canMoveDevice(ctx, d.team_id),
      };
    }),
    plans: planRows.map((p) => ({
      assetId: p.assetId,
      width: p.width,
      height: p.height,
      url: planUrl(a.orgSlug, p.assetId, p.sha),
      source: p.sourceMime ? { name: p.sourceName, url: `/api/orgs/${a.orgSlug}/buildings/plans/${p.assetId}/source` } : null,
      bytes: p.bytes,
      updatedAt: p.updatedAt,
    })),
  };
}

const coords = t.Object({ latitude: t.Number({ minimum: -90, maximum: 90 }), longitude: t.Number({ minimum: -180, maximum: 180 }) });
const rect = t.Object({ x: t.Number({ minimum: 0, maximum: 1 }), y: t.Number({ minimum: 0, maximum: 1 }), w: t.Number({ minimum: 0.002, maximum: 1 }), h: t.Number({ minimum: 0.002, maximum: 1 }) });
const placeFields = {
  name: t.String({ minLength: 1, maxLength: 120 }),
  parentId: t.Optional(t.Union([t.String({ format: "uuid" }), t.Null()])),
  teamId: t.Optional(t.Union([t.String({ format: "uuid" }), t.Null()])),
  level: t.Optional(t.Union([t.Integer({ minimum: -20, maximum: 300 }), t.Null()])),
  areaM2: t.Optional(t.Union([t.Number({ minimum: 0, maximum: 1e7 }), t.Null()])),
  capacity: t.Optional(t.Union([t.Integer({ minimum: 0, maximum: 100000 }), t.Null()])),
  use: t.Optional(t.Union([oneOf([...SPACE_USES]), t.Null()])),
  coords: t.Optional(t.Union([coords, t.Null()])),
  // D94: the outline of a site, building or area (GeoJSON Polygon, [lng, lat])
  boundary: t.Optional(t.Union([t.Object({ type: t.Literal("Polygon"), coordinates: t.Array(t.Array(t.Array(t.Number(), { minItems: 2, maxItems: 3 }), { maxItems: 501 }), { minItems: 1, maxItems: 1 }) }), t.Null()])),
};

// May the caller give a place this owning team? Org admins: any team or none; leads: one they lead.
function teamAllowed(rights: TeamRights, teamId: string | null | undefined) {
  return rights.orgAdmin || (!!teamId && rights.lead.has(teamId));
}

// D93: the place rules (src/places/register.ts): a place sits only in a place, each kind where it belongs.
async function checkParent(orgId: string, kind: PlaceKind, parentId: string | null | undefined, selfId?: string): Promise<string | null> {
  if (parentId === selfId && parentId) return "a place can't be inside itself";
  let p: { category: string | null; type: string | null } | null = null;
  if (parentId) {
    const [row] = await db.select({ category: assets.category, type: assets.asset_type }).from(assets).where(and(eq(assets.organization_id, orgId), eq(assets.id, parentId)));
    if (!row) return "parent not found";
    p = row;
  }
  return placeParentProblem(kind, p);
}

async function readBody(request: Request, max: number) {
  const len = Number(request.headers.get("content-length") ?? 0);
  if (len > max) return null;
  const buf = Buffer.from(await request.arrayBuffer());
  return buf.length && buf.length <= max ? buf : null;
}

const params = t.Object({ org: t.String(), id: t.String({ format: "uuid" }) });

export const buildingsRoutes = new Elysia()
  .get("/api/orgs/:org/buildings", async ({ request, set, params }) => {
    const ctx = await access(request, set, params.org);
    if ("error" in ctx) return ctx;
    return snapshot(ctx);
  })
  .get("/api/orgs/:org/buildings/live", async ({ request, set, params }) => {
    const ctx = await access(request, set, params.org);
    if ("error" in ctx) return ctx;
    const inside = await insidePlaces(ctx.a.orgId, new Set((await placeRows(ctx.a.orgId)).map((r) => r.asset.id)));
    const devRows = inside.size ? await db.select({ id: devices.id }).from(devices).where(and(eq(devices.organization_id, ctx.a.orgId), inArray(devices.asset_id, [...inside.keys()]))) : [];
    const latest = await latestValues(ctx.a.orgSlug, devRows.map((d) => d.id), [...BUILDING_SENSOR_TYPES], new Date());
    return Object.fromEntries(
      [...latest.entries()].map(([id, m]) => [id, { lastSeen: Math.max(...[...m.values()].map((x) => x.t)), values: Object.fromEntries([...m.entries()].map(([k, x]) => [k, x.v])) }]),
    );
  })
  .get(
    "/api/orgs/:org/buildings/history",
    async ({ request, set, params, query }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      if (!BUILDING_SENSOR_TYPES.includes(query.type)) {
        set.status = 400;
        return { error: "unknown metric type" };
      }
      // The place and everything below it.
      const rows = await placeRows(ctx.a.orgId);
      const ids = new Set([query.place]);
      for (let grew = true; grew; ) {
        grew = false;
        for (const r of rows) if (r.asset.parent_asset_id && ids.has(r.asset.parent_asset_id) && !ids.has(r.asset.id)) ids.add(r.asset.id), (grew = true);
      }
      const inside = await insidePlaces(ctx.a.orgId, ids);
      const devRows = await db.select({ id: devices.id }).from(devices).where(and(eq(devices.organization_id, ctx.a.orgId), inArray(devices.asset_id, [...inside.keys()])));
      if (!devRows.length) return [];
      const hours = Math.min(Math.max(Number(query.hours ?? 24), 1), 24 * 31);
      const end = new Date();
      const series = await readSeries(ctx.a.orgSlug, { deviceId: devRows.map((d) => d.id), sensorType: [query.type] }, new Date(end.getTime() - hours * 3_600_000), end, 50_000).catch(() => []);
      const norm = (s?: string) => (s ?? "").replaceAll("-", "").toLowerCase();
      return series.map((s) => ({ deviceId: devRows.find((d) => norm(d.id) === norm(s.deviceId))?.id ?? s.deviceId, points: s.points }));
    },
    { query: t.Object({ place: t.String({ format: "uuid" }), type: t.String(), hours: t.Optional(t.String()) }) },
  )
  .get(
    "/api/orgs/:org/buildings/devices",
    async ({ request, set, params, query }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      const q = query.q?.trim();
      const rows = await db
        .select({ d: devices, assetName: assets.asset_name })
        .from(devices)
        .leftJoin(assets, eq(assets.id, devices.asset_id))
        .where(and(eq(devices.organization_id, ctx.a.orgId), eq(devices.kind, "end_device"), q ? or(ilike(devices.serial_number, `%${q}%`), ilike(devices.dev_eui, `%${q}%`), ilike(devices.device_model, `%${q}%`), ilike(assets.asset_name, `%${q}%`)) : undefined))
        .orderBy(asc(devices.device_model))
        .limit(300);
      return rows.map(({ d, assetName }) => ({ id: d.id, label: label(d), model: d.device_model, assetId: d.asset_id, assetName, teamId: d.team_id, canMove: canMoveDevice(ctx, d.team_id) }));
    },
    { query: t.Object({ q: t.Optional(t.String({ maxLength: 80 })) }) },
  )
  .post(
    "/api/orgs/:org/buildings/places",
    async ({ request, set, params, body }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      const { a, rights } = ctx;
      // A child place inherits its parent's team unless one is given.
      let teamId = body.teamId ?? null;
      if (body.parentId && body.teamId === undefined) {
        const [p] = await db.select({ team: assets.team_id }).from(assets).where(and(eq(assets.organization_id, a.orgId), eq(assets.id, body.parentId)));
        teamId = p?.team ?? null;
      }
      const mgrOk = manages(ctx, body.parentId ? await ctx.chainOf(body.parentId) : [], "admin") && (teamId === null || rights.member.has(teamId) || rights.orgAdmin);
      if (!teamAllowed(rights, teamId) && !mgrOk) {
        set.status = 403;
        return { error: "only org owners/admins, the leads of the owning team or the building's managers can add places" };
      }
      const bad = await checkParent(a.orgId, body.kind, body.parentId);
      if (bad) {
        set.status = 400;
        return { error: bad };
      }
      // D93: places are created here only (Smart Buildings managers), through registerPlace
      let row: { id: string };
      try {
        row = await db.transaction(async (tx) => {
        const asset = await registerPlace(tx, { orgId: a.orgId, kind: body.kind, name: body.name, parentId: body.parentId ?? null, teamId, coords: body.coords ?? null, boundary: body.boundary ?? null });
        const siblings = await tx.select({ id: assets.id }).from(assets).where(and(eq(assets.organization_id, a.orgId), body.parentId ? eq(assets.parent_asset_id, body.parentId) : eq(assets.asset_type, body.kind)));
        await tx.insert(placeDetails).values({ assetId: asset!.id, organizationId: a.orgId, level: body.level ?? null, areaM2: body.areaM2 ?? null, capacity: body.capacity ?? null, use: body.use ?? null, sort: siblings.length, booking: BOOKABLE_USES.has(body.use ?? "") ? "approval" : "off" });
        return asset!;
        });
      } catch (e) {
        if (e instanceof PlaceError) return (set.status = e.status), { error: e.message };
        throw e;
      }
      set.status = 201;
      return { id: row.id };
    },
    { body: t.Object({ kind: oneOf([...PLACE_KINDS]), ...placeFields }) },
  )
  .patch(
    "/api/orgs/:org/buildings/places/:id",
    async ({ request, set, params, body }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      const { a, rights } = ctx;
      const cur = await onePlace(a.orgId, params.id);
      if (!cur) {
        set.status = 404;
        return { error: "place not found" };
      }
      if (!(await canEditPlace(ctx, cur.asset)) || (body.teamId !== undefined && !teamAllowed(rights, body.teamId) && !(managesAny(ctx, "admin") && !!body.teamId && rights.member.has(body.teamId)))) {
        set.status = 403;
        return { error: "only org owners/admins, or the leads of the owning team, can edit this place" };
      }
      if (body.parentId !== undefined) {
        const bad = await checkParent(a.orgId, cur.asset.asset_type as PlaceKind, body.parentId, params.id);
        if (bad) {
          set.status = 400;
          return { error: bad };
        }
      }
      const ap: Partial<typeof assets.$inferInsert> = { updated_at: new Date() };
      if (body.name !== undefined) ap.asset_name = body.name.trim();
      if (body.parentId !== undefined) ap.parent_asset_id = body.parentId;
      if (body.teamId !== undefined) ap.team_id = body.teamId;
      if (body.coords !== undefined) ap.asset_coords = body.coords;
      if (body.boundary !== undefined) {
        try {
          ap.boundary = normalizeBoundary(cur.asset.asset_type ?? "", body.boundary);
        } catch (e) {
          if (e instanceof PlaceError) return (set.status = e.status), { error: e.message };
          throw e;
        }
      }
      const sp: Partial<typeof placeDetails.$inferInsert> = { updatedAt: new Date() };
      if (body.level !== undefined) sp.level = body.level;
      if (body.areaM2 !== undefined) sp.areaM2 = body.areaM2;
      if (body.capacity !== undefined) sp.capacity = body.capacity;
      if (body.use !== undefined) sp.use = body.use;
      if (body.shape !== undefined) sp.shape = body.shape as Rect | null;
      if (body.sort !== undefined) sp.sort = body.sort;
      if (body.booking !== undefined) sp.booking = body.booking;
      await db.transaction(async (tx) => {
        await tx.update(assets).set(ap).where(eq(assets.id, params.id));
        await tx.insert(placeDetails).values({ assetId: params.id, organizationId: a.orgId, ...sp }).onConflictDoUpdate({ target: placeDetails.assetId, set: sp });
      });
      return { ok: true };
    },
    { params, body: t.Partial(t.Object({ ...placeFields, shape: t.Union([rect, t.Null()]), sort: t.Integer({ minimum: 0, maximum: 10000 }), booking: oneOf([...BOOKING_MODES]) })) },
  )
  .delete(
    "/api/orgs/:org/buildings/places/:id",
    async ({ request, set, params }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      const cur = await onePlace(ctx.a.orgId, params.id);
      if (!cur) {
        set.status = 404;
        return { error: "place not found" };
      }
      if (!(await canEditPlace(ctx, cur.asset))) {
        set.status = 403;
        return { error: "only org owners/admins, the leads of the owning team or the building's managers can delete this place" };
      }
      const [child] = await db.select({ id: assets.id }).from(assets).where(eq(assets.parent_asset_id, params.id)).limit(1);
      const [dev] = await db.select({ id: devices.id }).from(devices).where(eq(devices.asset_id, params.id)).limit(1);
      const [sen] = await db.select({ id: sensors.id }).from(sensors).where(eq(sensors.asset_id, params.id)).limit(1);
      if (child || dev || sen) {
        set.status = 409;
        return { error: child ? "move or delete what is inside it first (places, points, equipment)" : "move its devices out first" };
      }
      await db.delete(assets).where(and(eq(assets.id, params.id), eq(assets.organization_id, ctx.a.orgId)));
      return { ok: true };
    },
    { params },
  )
  .put(
    "/api/orgs/:org/buildings/places/:id/devices",
    async ({ request, set, params, body }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      const { a, rights } = ctx;
      const cur = await onePlace(a.orgId, params.id);
      if (!cur) {
        set.status = 404;
        return { error: "place not found" };
      }
      if (!(await canEditPlace(ctx, cur.asset))) {
        set.status = 403;
        return { error: "only org owners/admins, the leads of the owning team or the building's managers can change this place" };
      }
      // devices at a measurement point or on equipment inside this place stay there (moved in Devices, not here)
      const inside = await insidePlaces(a.orgId, new Set([params.id]));
      const viaIds = new Set(
        inside.size > 1 ? (await db.select({ id: devices.id }).from(devices).where(and(eq(devices.organization_id, a.orgId), inArray(devices.asset_id, [...inside.keys()].filter((k) => k !== params.id))))).map((d) => d.id) : [],
      );
      const want = [...new Set(body.deviceIds)].filter((id) => !viaIds.has(id));
      const current = await db.select({ id: devices.id, team: devices.team_id }).from(devices).where(and(eq(devices.organization_id, a.orgId), eq(devices.asset_id, params.id)));
      const adding = want.length ? await db.select({ id: devices.id, team: devices.team_id }).from(devices).where(and(eq(devices.organization_id, a.orgId), inArray(devices.id, want))) : [];
      if (adding.length !== want.length) {
        set.status = 400;
        return { error: "unknown device" };
      }
      const removing = current.filter((d) => !want.includes(d.id));
      const touched = [...adding.filter((d) => !current.some((c) => c.id === d.id)), ...removing];
      const denied = touched.filter((d) => !canMoveDevice(ctx, d.team));
      if (denied.length) {
        set.status = 403;
        return { error: "you can't move devices of a team you don't lead", devices: denied.map((d) => d.id) };
      }
      await db.transaction(async (tx) => {
        if (removing.length) {
          await tx.update(devices).set({ asset_id: null, updated_at: new Date() }).where(inArray(devices.id, removing.map((d) => d.id)));
          await tx.delete(placements).where(inArray(placements.deviceId, removing.map((d) => d.id)));
        }
        if (want.length) await tx.update(devices).set({ asset_id: params.id, updated_at: new Date() }).where(inArray(devices.id, want));
      });
      return { ok: true };
    },
    { params, body: t.Object({ deviceIds: t.Array(t.String({ format: "uuid" }), { maxItems: 500 }) }) },
  )
  .put(
    "/api/orgs/:org/buildings/plans/:id",
    async ({ request, set, params, query }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      const cur = await onePlace(ctx.a.orgId, params.id);
      if (!cur || !["building", "floor"].includes(cur.asset.asset_type ?? "")) {
        set.status = 404;
        return { error: "building or floor not found" };
      }
      if (!(await canEditPlace(ctx, cur.asset))) {
        set.status = 403;
        return { error: "only org owners/admins, the leads of the owning team or the building's managers can change the plan" };
      }
      const buf = await readBody(request, PLAN_MAX);
      if (!buf) {
        set.status = 413;
        return { error: "the plan image must be at most 15 MB" };
      }
      const mime = sniffImage(buf);
      if (!mime || !PLAN_TYPES.has(mime)) {
        set.status = 415;
        return { error: "PNG, JPEG, WebP or SVG (a PDF is converted in the browser)" };
      }
      const w = Math.round(Number(query.w)),
        h = Math.round(Number(query.h));
      if (!(w > 0 && h > 0 && w < 30000 && h < 30000)) {
        set.status = 400;
        return { error: "w and h (the image size in pixels) are required" };
      }
      const sha = createHash("sha256").update(buf).digest("hex");
      // A new image drops the previous original (it no longer matches).
      const values = { image: buf, imageMime: mime, width: w, height: h, sha, bytes: buf.length, source: null, sourceMime: null, sourceName: null, updatedBy: ctx.a.userId, updatedAt: new Date() };
      await db.insert(plans).values({ organizationId: ctx.a.orgId, assetId: params.id, ...values }).onConflictDoUpdate({ target: plans.assetId, set: values });
      return { ok: true, url: planUrl(ctx.a.orgSlug, params.id, sha) };
    },
    { params, query: t.Object({ w: t.String(), h: t.String() }), parse: "none" },
  )
  .put(
    "/api/orgs/:org/buildings/plans/:id/source",
    async ({ request, set, params, query }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      const cur = await onePlace(ctx.a.orgId, params.id);
      if (!cur || !(await canEditPlace(ctx, cur.asset))) {
        set.status = cur ? 403 : 404;
        return { error: cur ? "not allowed" : "not found" };
      }
      const buf = await readBody(request, SOURCE_MAX);
      if (!buf || buf.subarray(0, 5).toString("latin1") !== "%PDF-") {
        set.status = 415;
        return { error: "a PDF of at most 30 MB" };
      }
      const [row] = await db
        .update(plans)
        .set({ source: buf, sourceMime: "application/pdf", sourceName: (query.name ?? "plan.pdf").slice(0, 200), bytes: buf.length })
        .where(and(eq(plans.assetId, params.id), eq(plans.organizationId, ctx.a.orgId)))
        .returning({ id: plans.id });
      if (!row) {
        set.status = 409;
        return { error: "upload the plan image first" };
      }
      return { ok: true };
    },
    { params, query: t.Object({ name: t.Optional(t.String()) }), parse: "none" },
  )
  .get(
    "/api/orgs/:org/buildings/plans/:id/:file",
    async ({ request, set, params }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      if (params.file !== "image" && params.file !== "source") {
        set.status = 404;
        return { error: "not found" };
      }
      const [meta] = await db.select({ sha: plans.sha, name: plans.sourceName }).from(plans).where(and(eq(plans.assetId, params.id), eq(plans.organizationId, ctx.a.orgId)));
      if (!meta) {
        set.status = 404;
        return { error: "no plan" };
      }
      const etag = `"${meta.sha.slice(0, 32)}${params.file === "source" ? "-src" : ""}"`;
      const base = { etag, "cache-control": "private, max-age=86400", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; img-src data:" };
      if (request.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers: base });
      const col = params.file === "image" ? { data: plans.image, mime: plans.imageMime } : { data: plans.source, mime: plans.sourceMime };
      const [row] = await db.select(col).from(plans).where(eq(plans.assetId, params.id));
      if (!row?.data) {
        set.status = 404;
        return { error: "no file" };
      }
      const headers: Record<string, string> = { ...base, "content-type": row.mime ?? "application/octet-stream" };
      if (params.file === "source") headers["content-disposition"] = `attachment; filename="${(meta.name ?? "plan.pdf").replace(/[^\w.\- ]/g, "_")}"`;
      return new Response(new Uint8Array(row.data), { headers });
    },
    { params: t.Object({ org: t.String(), id: t.String({ format: "uuid" }), file: t.String() }) },
  )
  .delete(
    "/api/orgs/:org/buildings/plans/:id",
    async ({ request, set, params }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      const cur = await onePlace(ctx.a.orgId, params.id);
      if (!cur || !(await canEditPlace(ctx, cur.asset))) {
        set.status = cur ? 403 : 404;
        return { error: cur ? "not allowed" : "not found" };
      }
      await db.delete(plans).where(and(eq(plans.assetId, params.id), eq(plans.organizationId, ctx.a.orgId)));
      return { ok: true };
    },
    { params },
  )
  .put(
    "/api/orgs/:org/buildings/plans/:id/layout",
    async ({ request, set, params, body }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      const { a, rights } = ctx;
      const cur = await onePlace(a.orgId, params.id);
      if (!cur || !(await canEditPlace(ctx, cur.asset))) {
        set.status = cur ? 403 : 404;
        return { error: cur ? "only org owners/admins, the leads of the owning team or the building's managers can edit the plan" : "not found" };
      }
      const devIds = body.devices?.map((d) => d.id) ?? [];
      const devRows = devIds.length ? await db.select({ id: devices.id, team: devices.team_id }).from(devices).where(and(eq(devices.organization_id, a.orgId), inArray(devices.id, devIds))) : [];
      if (devRows.length !== new Set(devIds).size || devRows.some((d) => !canMoveDevice(ctx, d.team))) {
        set.status = 403;
        return { error: "unknown device, or one of a team you don't lead" };
      }
      // Rooms must be children of this plan's floor/building.
      const roomIds = body.rooms?.map((r) => r.id) ?? [];
      const roomRows = roomIds.length ? await db.select({ id: assets.id, parent: assets.parent_asset_id, team: assets.team_id }).from(assets).where(and(eq(assets.organization_id, a.orgId), inArray(assets.id, roomIds))) : [];
      const roomOk = await Promise.all(roomRows.map((r) => canEditPlace(ctx, { id: r.id, team_id: r.team })));
      if (roomRows.length !== new Set(roomIds).size || roomRows.some((r, i) => r.parent !== params.id || !roomOk[i])) {
        set.status = 400;
        return { error: "rooms must be inside this floor and editable by you" };
      }
      await db.transaction(async (tx) => {
        for (const d of body.devices ?? []) {
          if ("remove" in d) await tx.delete(placements).where(eq(placements.deviceId, d.id));
          else
            await tx
              .insert(placements)
              .values({ deviceId: d.id, organizationId: a.orgId, planAssetId: params.id, x: d.x, y: d.y })
              .onConflictDoUpdate({ target: placements.deviceId, set: { planAssetId: params.id, x: d.x, y: d.y } });
        }
        for (const r of body.rooms ?? []) {
          await tx
            .insert(placeDetails)
            .values({ assetId: r.id, organizationId: a.orgId, shape: r.shape })
            .onConflictDoUpdate({ target: placeDetails.assetId, set: { shape: r.shape, updatedAt: new Date() } });
        }
      });
      return { ok: true };
    },
    {
      params,
      body: t.Object({
        devices: t.Optional(
          t.Array(t.Union([t.Object({ id: t.String({ format: "uuid" }), x: t.Number({ minimum: 0, maximum: 1 }), y: t.Number({ minimum: 0, maximum: 1 }) }), t.Object({ id: t.String({ format: "uuid" }), remove: t.Literal(true) })]), { maxItems: 500 }),
        ),
        rooms: t.Optional(t.Array(t.Object({ id: t.String({ format: "uuid" }), shape: t.Union([rect, t.Null()]) }), { maxItems: 500 })),
      }),
    },
  )
  // The sensor map's Buildings layer: every building with a position, how many floors/rooms it has
  // and its devices, so the map can show live comfort per building. Needs the maps app; links into
  // the Buildings app only when the caller has it too (canOpen).
  .get("/api/orgs/:org/map/buildings", async ({ request, set, params }) => {
    const ctx = await access(request, set, params.org, ["maps"]);
    if ("error" in ctx) return ctx;
    const rows = await placeRows(ctx.a.orgId);
    const byId = new Map(rows.map((r) => [r.asset.id, r.asset]));
    const buildingOf = (id: string): string | null => {
      for (let cur = byId.get(id), i = 0; cur && i < 10; cur = cur.parent_asset_id ? byId.get(cur.parent_asset_id) : undefined, i++) if (cur.asset_type === "building") return cur.id;
      return null;
    };
    const inside = await insidePlaces(ctx.a.orgId, new Set(rows.map((r) => r.asset.id)));
    const devRows = (inside.size ? await db.select({ id: devices.id, asset: devices.asset_id }).from(devices).where(and(eq(devices.organization_id, ctx.a.orgId), inArray(devices.asset_id, [...inside.keys()]))) : []).map((d) => ({ ...d, asset: d.asset ? (inside.get(d.asset)?.place ?? d.asset) : null }));
    const canOpen = !isDenied(await resolveAccess(request, ["buildings"], { orgParam: "org" }, { org: params.org }));
    const latest = await latestValues(ctx.a.orgSlug, devRows.map((d) => d.id), [...BUILDING_SENSOR_TYPES], new Date());
    const summary = (ids: string[]) => {
      const out: Record<string, number> = {};
      for (const m of BUILDING_METRICS) {
        const xs = ids.map((id) => deviceMetric(m, Object.fromEntries([...(latest.get(id) ?? new Map()).entries()].map(([k, x]) => [k, x.v])))).filter((v): v is number => v !== undefined);
        const v = rollup(m.agg, xs);
        if (v !== undefined) out[m.key] = v;
      }
      return out;
    };
    return rows
      .filter((r) => r.asset.asset_type === "building" && r.asset.asset_coords)
      .map(({ asset: b }) => ({
        id: b.id,
        name: b.asset_name,
        coords: b.asset_coords as { latitude: number; longitude: number },
        floors: rows.filter((r) => r.asset.asset_type === "floor" && r.asset.parent_asset_id === b.id).length,
        rooms: rows.filter((r) => (r.asset.asset_type === "room" || r.asset.asset_type === "zone") && buildingOf(r.asset.id) === b.id).length,
        devices: devRows.filter((d) => d.asset && buildingOf(d.asset) === b.id).length,
        values: summary(devRows.filter((d) => d.asset && buildingOf(d.asset) === b.id).map((d) => d.id)),
        canOpen,
      }));
  })
  // D94: the outlines of sites, buildings and outdoor areas (a soccer field, a crop field, a parking lot) for the map.
  .get("/api/orgs/:org/map/outlines", async ({ request, set, params }) => {
    const ctx = await access(request, set, params.org, ["maps"]);
    if ("error" in ctx) return ctx;
    const rows = await db
      .select({ asset: assets, details: placeDetails })
      .from(assets)
      .leftJoin(placeDetails, eq(placeDetails.assetId, assets.id))
      .where(and(eq(assets.organization_id, ctx.a.orgId), eq(assets.category, "place"), inArray(assets.asset_type, [...MAPPED_PLACE_KINDS])));
    return rows
      .filter((r) => r.asset.boundary)
      .map(({ asset: a, details: x }) => ({ id: a.id, name: a.asset_name, kind: a.asset_type as PlaceKind, use: x?.use ?? null, boundary: a.boundary as GeoPolygon }));
  });
