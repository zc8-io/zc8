// Irrigation app API (DECISIONS.md D51) -- one org app (D43): every site is the org's, usually run by
// a team (irrigation.sites.team_id: the Agro team). Every app user sees every site (?team= narrows to
// that team's grant); per site (itemRights) org owners/admins, the owning team's leads and teams
// granted "manager" edit the layout and experiments, operators (and the team's members) write the
// field log.
//
//   GET    /api/orgs/:org/irrigation?team=                         sites
//   POST   /api/orgs/:org/irrigation/sites                         { name, description?, background?, widthM?, lengthM?, teamId? }
//   GET    /api/orgs/:org/irrigation/sites/:id                     site + elements + experiments + device picker
//   PATCH  /api/orgs/:org/irrigation/sites/:id                     { name?, description? }
//   DELETE /api/orgs/:org/irrigation/sites/:id
//   PUT    /api/orgs/:org/irrigation/sites/:id/layout              { background, widthM, lengthM, elements, pipes, zones }  (the whole layout)
//   GET    /api/orgs/:org/irrigation/sites/:id/live                latest readings per element (+ hydrometer flow, soil %)
//   POST   /api/orgs/:org/irrigation/sites/:id/experiments         { name, description?, status?, startsOn, endsOn?, treatments }
//   PATCH  /api/orgs/:org/irrigation/experiments/:id               same fields, optional
//   DELETE /api/orgs/:org/irrigation/experiments/:id
//   GET    /api/orgs/:org/irrigation/experiments/:id/data?from&to  hourly soil/weather series, daily water per zone, the log
//   POST   /api/orgs/:org/irrigation/experiments/:id/notes         { at?, kind, text, amount?, unit?, zones? }
//   DELETE /api/orgs/:org/irrigation/notes/:id
//
// Valves are shown, never driven: opening one is a device command (D33 engine) and stays out of
// this app until a controller's commands are modelled from its manual.
import { registerEquipment } from "../places/register";
import { Elysia, t } from "elysia";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { db } from "../db/client";
import { projects } from "../db/projects/schema";
import { assets, devices, sensors } from "../db/schema";
import {
  ASSET_ELEMENTS,
  ELEMENT_KINDS,
  EXPERIMENT_STATUSES,
  NOTE_KINDS,
  SITE_BACKGROUNDS,
  elements,
  experimentNotes,
  experiments,
  sites,
  type Element,
  type ElementConfig,
  type ElementKind,
  type Pipe,
  type Pt,
  type Site,
  type Zone,
} from "../db/irrigation/schema";
import { isDenied, resolveAccess } from "../access/guard";
import { appView, isDeniedView, itemRights, mayOwn, ownerChoices, ownerFor, type AppView } from "../access/app-view";
import { readSensors, type Point } from "../data/series";
import { counterByDay } from "../data/aggregates";
import { oneOf } from "../lib/one-of";
import { slugify } from "../lib/slug";

type Status = { status?: number | string };
type Ctx = AppView;

async function access(request: Request, set: Status, orgSlug: string, teamSlug?: string) {
  const a = await resolveAccess(request, ["irrigation"], { orgParam: "org" }, { org: orgSlug });
  if (isDenied(a)) {
    set.status = a.status;
    return { error: a.error } as const;
  }
  const v = await appView(a, "irrigation", teamSlug);
  if (isDeniedView(v)) {
    set.status = v.status;
    return { error: v.error } as const;
  }
  return v;
}

const fail = (set: Status, status: number, error: string) => ((set.status = status), { error });

async function siteOf(c: Ctx, id: string) {
  const [s] = await db.select().from(sites).where(and(eq(sites.id, id), eq(sites.organizationId, c.orgId)));
  return s && c.allowsItem(s) ? { ...s, ...itemRights(c, s) } : undefined;
}

// Which sensor types each kind of element reads from its device.
export const KIND_TYPES: Record<ElementKind, string[]> = {
  soil: ["soil_moisture", "soil_moisture_raw", "soil_temp", "electrical_conductivity"],
  hydrometer: ["pulse_count", "water_flow"],
  pressure: ["water_pressure"],
  weather: ["air_temp", "air_rh", "rain_depth", "wind_speed", "wind_dir", "solar_rad"],
  valve: ["solenoid_valve_status"],
  sprinkler: [],
  pump: [],
  tank: ["water_level"],
  source: [],
};
const PICKER_TYPES = [...new Set(Object.values(KIND_TYPES).flat())];
const isAssetKind = (k: string) => (ASSET_ELEMENTS as readonly string[]).includes(k);

const deviceLabel = (d: { device_model: string; serial_number: string | null; dev_eui: string | null; mac_address: string | null; id: string }) =>
  `${d.device_model.toUpperCase()} · ${d.serial_number ?? d.dev_eui ?? d.mac_address ?? d.id.slice(0, 8)}`;

// The org's devices that can sit on a layout (they report one of PICKER_TYPES), as the caller sees them.
async function pickerDevices(c: Ctx) {
  const rows = await db
    .select({ id: sensors.id, deviceId: sensors.device_id, type: sensors.sensor_type, index: sensors.device_index, name: sensors.sensor_name })
    .from(sensors)
    .where(and(eq(sensors.organization_id, c.orgId), eq(sensors.allow, true), inArray(sensors.sensor_type, PICKER_TYPES)))
    .orderBy(asc(sensors.sensor_type), asc(sensors.device_index));
  const ids = [...new Set(rows.map((r) => r.deviceId))];
  const devs = ids.length ? (await db.select().from(devices).where(and(eq(devices.organization_id, c.orgId), inArray(devices.id, ids)))).filter((d) => c.sees(d)) : [];
  return devs
    .map((d) => ({
      id: d.id,
      model: d.device_model,
      label: deviceLabel(d),
      sensors: rows.filter((r) => r.deviceId === d.id).map((r) => ({ id: r.id, type: r.type, index: r.index, name: r.name })),
    }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

// ── Layout validation ───────────────────────────────────────────────────────────────────────────
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Number.isFinite(v) ? v : lo));
const pt = t.Tuple([t.Number(), t.Number()]);
const elementBody = t.Object({
  id: t.String({ format: "uuid" }),
  kind: oneOf(ELEMENT_KINDS),
  name: t.String({ minLength: 1, maxLength: 80 }),
  x: t.Number(),
  y: t.Number(),
  assetId: t.Optional(t.Union([t.String({ format: "uuid" }), t.Null()])),
  deviceId: t.Optional(t.Union([t.String({ format: "uuid" }), t.Null()])),
  config: t.Optional(
    t.Object({
      radius: t.Optional(t.Number({ minimum: 0, maximum: 100 })),
      arc: t.Optional(t.Number({ minimum: 0, maximum: 360 })),
      depths: t.Optional(t.Record(t.String(), t.Number({ minimum: 0, maximum: 500 }))),
      calibration: t.Optional(t.Record(t.String(), t.Object({ a: t.Number(), b: t.Number() }))),
      litersPerPulse: t.Optional(t.Number({ exclusiveMinimum: 0, maximum: 10_000 })),
      channel: t.Optional(t.Integer({ minimum: 0, maximum: 64 })),
    }),
  ),
});
const layoutBody = t.Object({
  background: oneOf(SITE_BACKGROUNDS),
  widthM: t.Number({ minimum: 1, maximum: 2000 }),
  lengthM: t.Number({ minimum: 1, maximum: 2000 }),
  elements: t.Array(elementBody, { maxItems: 500 }),
  pipes: t.Array(
    t.Object({ id: t.String({ maxLength: 64 }), from: t.String({ format: "uuid" }), to: t.String({ format: "uuid" }), bends: t.Optional(t.Array(pt, { maxItems: 50 })), label: t.Optional(t.String({ maxLength: 60 })) }),
    { maxItems: 1000 },
  ),
  zones: t.Array(
    t.Object({
      id: t.String({ maxLength: 64 }),
      name: t.String({ minLength: 1, maxLength: 80 }),
      color: t.Optional(t.String({ maxLength: 20 })),
      polygon: t.Array(pt, { minItems: 3, maxItems: 100 }),
      valve: t.Optional(t.Union([t.String({ format: "uuid" }), t.Null()])),
      meter: t.Optional(t.Union([t.String({ format: "uuid" }), t.Null()])),
      targetMin: t.Optional(t.Union([t.Number({ minimum: 0, maximum: 100 }), t.Null()])),
      targetMax: t.Optional(t.Union([t.Number({ minimum: 0, maximum: 100 }), t.Null()])),
    }),
    { maxItems: 100 },
  ),
});
type LayoutBody = typeof layoutBody.static;

async function uniqueSlug(orgId: string, name: string, taken?: Set<string>) {
  const have = taken ?? new Set((await db.select({ s: assets.asset_slug }).from(assets).where(eq(assets.organization_id, orgId))).map((r) => r.s));
  const base = slugify(name);
  let slug = base;
  for (let i = 2; have.has(slug); i++) slug = `${base}-${i}`;
  have.add(slug);
  return slug;
}

// Registry assets an element created can go when the element goes: of an element kind, with no
// devices and no child assets (anything else is the registry's, not ours).
async function dropOrphanAssets(orgId: string, ids: string[]) {
  if (!ids.length) return;
  const rows = await db.select({ id: assets.id, type: assets.asset_type }).from(assets).where(and(eq(assets.organization_id, orgId), inArray(assets.id, ids)));
  const candidates = rows.filter((r) => r.type && [...ASSET_ELEMENTS, "field"].includes(r.type)).map((r) => r.id);
  if (!candidates.length) return;
  const used = new Set([
    ...(await db.select({ id: devices.asset_id }).from(devices).where(inArray(devices.asset_id, candidates))).map((r) => r.id),
    ...(await db.select({ id: assets.parent_asset_id }).from(assets).where(inArray(assets.parent_asset_id, candidates))).map((r) => r.id),
    ...(await db.select({ id: elements.assetId }).from(elements).where(inArray(elements.assetId, candidates))).map((r) => r.id),
  ]);
  const free = candidates.filter((id) => !used.has(id));
  if (free.length) await db.delete(assets).where(and(eq(assets.organization_id, orgId), inArray(assets.id, free)));
}

async function saveLayout(c: Ctx, site: Site, body: LayoutBody): Promise<string | null> {
  const W = body.widthM;
  const L = body.lengthM;
  const current = await db.select().from(elements).where(eq(elements.siteId, site.id));
  const mine = new Map(current.map((e) => [e.id, e]));
  const ids = body.elements.map((e) => e.id);
  if (new Set(ids).size !== ids.length) return "duplicate element ids";
  const fresh = ids.filter((id) => !mine.has(id));
  if (fresh.length && (await db.select({ id: elements.id }).from(elements).where(inArray(elements.id, fresh))).length) return "element ids belong to another site";
  // Devices must be the org's and visible to the caller; assets the org's.
  const devIds = [...new Set(body.elements.map((e) => e.deviceId).filter((x): x is string => !!x))];
  if (devIds.length) {
    const ok = new Set(
      (await db.select().from(devices).where(and(eq(devices.organization_id, c.orgId), inArray(devices.id, devIds)))).filter((d) => c.sees(d)).map((d) => d.id),
    );
    const bad = devIds.find((d) => !ok.has(d));
    if (bad) return `unknown device ${bad}`;
  }
  const assetIds = [...new Set(body.elements.map((e) => e.assetId).filter((x): x is string => !!x))];
  const assetRows = assetIds.length ? await db.select().from(assets).where(and(eq(assets.organization_id, c.orgId), inArray(assets.id, assetIds))) : [];
  if (assetRows.length !== assetIds.length) return "unknown asset";
  const assetById = new Map(assetRows.map((a) => [a.id, a]));

  const known = new Set(ids);
  const pipes: Pipe[] = body.pipes
    .filter((p) => known.has(p.from) && known.has(p.to) && p.from !== p.to)
    .map((p) => ({ id: p.id, from: p.from, to: p.to, ...(p.bends?.length ? { bends: p.bends.map(([x, y]) => [clamp(x, 0, W), clamp(y, 0, L)] as Pt) } : {}), ...(p.label ? { label: p.label } : {}) }));
  const zones: Zone[] = body.zones.map((z) => ({
    id: z.id,
    name: z.name,
    ...(z.color ? { color: z.color } : {}),
    polygon: z.polygon.map(([x, y]) => [clamp(x, 0, W), clamp(y, 0, L)] as Pt),
    valve: z.valve && known.has(z.valve) ? z.valve : null,
    meter: z.meter && known.has(z.meter) ? z.meter : null,
    targetMin: z.targetMin ?? null,
    targetMax: z.targetMax ?? null,
  }));

  let taken: Set<string> | undefined;
  const removed = current.filter((e) => !known.has(e.id));
  await db.transaction(async (tx) => {
    for (const e of body.elements) {
      let assetId = e.assetId ?? null;
      if (isAssetKind(e.kind)) {
        // Sprinklers, valves, pumps, tanks are registry assets (they carry no sensors): create one
        // the first time, keep its name in step with the element's.
        const prev = assetId ? assetById.get(assetId) : undefined;
        if (!assetId) {
          // D93: equipment, through the one way in (it gets its Inventory item and placement history)
          taken ??= new Set((await tx.select({ s: assets.asset_slug }).from(assets).where(eq(assets.organization_id, c.orgId))).map((r) => r.s));
          const a = await registerEquipment(tx, {
            orgId: c.orgId, teamId: site.teamId, name: e.name, type: e.kind, parentId: site.assetId,
            slug: await uniqueSlug(c.orgId, `${site.name} ${e.name}`, taken), via: "irrigation", createdBy: c.userId ?? null,
          });
          assetId = a.id;
        } else if (prev && prev.asset_type === e.kind && prev.asset_name !== e.name) {
          await tx.update(assets).set({ asset_name: e.name, updated_at: new Date() }).where(eq(assets.id, assetId));
        }
      }
      const cfg: ElementConfig = e.config ?? {};
      const row = { kind: e.kind, name: e.name, x: clamp(e.x, 0, W), y: clamp(e.y, 0, L), assetId, deviceId: e.deviceId ?? null, config: cfg };
      if (mine.has(e.id)) await tx.update(elements).set(row).where(eq(elements.id, e.id));
      else await tx.insert(elements).values({ id: e.id, organizationId: c.orgId, siteId: site.id, ...row });
    }
    if (removed.length) await tx.delete(elements).where(inArray(elements.id, removed.map((e) => e.id)));
    await tx.update(sites).set({ background: body.background, widthM: W, lengthM: L, pipes, zones, updatedAt: new Date() }).where(eq(sites.id, site.id));
  });
  await dropOrphanAssets(c.orgId, removed.map((e) => e.assetId).filter((x): x is string => !!x));
  return null;
}

// ── Readings ────────────────────────────────────────────────────────────────────────────────────
type SensorRow = { id: string; deviceId: string; type: string; index: number | null; name: string | null };

// The sensors each element reads: its kind's types on its device (a valve: only its channel).
async function elementSensors(els: Element[]) {
  const devIds = [...new Set(els.map((e) => e.deviceId).filter((x): x is string => !!x))];
  const rows: SensorRow[] = devIds.length
    ? await db
        .select({ id: sensors.id, deviceId: sensors.device_id, type: sensors.sensor_type, index: sensors.device_index, name: sensors.sensor_name })
        .from(sensors)
        .where(and(inArray(sensors.device_id, devIds), eq(sensors.allow, true), inArray(sensors.sensor_type, PICKER_TYPES)))
    : [];
  const out = new Map<string, SensorRow[]>();
  for (const e of els) {
    if (!e.deviceId) continue;
    const types = KIND_TYPES[e.kind] ?? [];
    out.set(
      e.id,
      rows.filter((s) => s.deviceId === e.deviceId && types.includes(s.type) && (e.kind !== "valve" || e.config.channel === undefined || s.index === e.config.channel || s.index === null)),
    );
  }
  return out;
}

const soilPct = (e: Element, s: SensorRow, v: number) => {
  if (s.type === "soil_moisture") return v;
  const cal = e.config.calibration?.[s.id];
  return s.type === "soil_moisture_raw" && cal ? cal.a * v + cal.b : null;
};
// Increase of a cumulative counter over a window (positive steps; resets ignored).
const increase = (pts: Point[]) => pts.reduce((sum, p, i) => (i && p.v > pts[i - 1]!.v ? sum + p.v - pts[i - 1]!.v : sum), 0);

async function live(c: Ctx, site: Site) {
  const els = await db.select().from(elements).where(eq(elements.siteId, site.id));
  const bySensor = await elementSensors(els);
  const all = [...new Map([...bySensor.values()].flat().map((s) => [s.id, s])).values()];
  const now = Date.now();
  const failed = new Map<string, string>();
  const hist = all.length
    ? await readSensors(c.orgSlug, all.map((s) => ({ sensorId: s.id, deviceId: s.deviceId, sensorType: s.type })), new Date(now - 24 * 3600_000), new Date(now), failed)
    : new Map<string, Point[]>();
  const out: Record<string, unknown> = {};
  for (const e of els) {
    const list = bySensor.get(e.id) ?? [];
    if (!list.length) continue;
    const readings = list.map((s) => {
      const pts = hist.get(s.id) ?? [];
      const last = pts.at(-1);
      return {
        sensorId: s.id,
        type: s.type,
        index: s.index,
        name: s.name,
        v: last?.v ?? null,
        t: last?.t ?? null,
        depth: e.config.depths?.[s.id] ?? null,
        pct: last && e.kind === "soil" ? soilPct(e, s, last.v) : null,
        // hydrometer: liters over the last hour
        litersLastHour: s.type === "pulse_count" ? increase(pts.filter((p) => p.t >= now - 3600_000 - 10 * 60_000)) * (e.config.litersPerPulse ?? 1) : undefined,
      };
    });
    const lastSeen = Math.max(0, ...readings.map((r) => r.t ?? 0)) || null;
    out[e.id] = { lastSeen, readings, error: list.map((s) => failed.get(s.id)).find(Boolean) ?? null };
  }
  return { at: now, elements: out };
}

// Hourly averages of raw points (for long experiment charts).
function hourly(pts: Point[]): [number, number][] {
  const b = new Map<number, { s: number; n: number }>();
  for (const p of pts) {
    const h = Math.floor(p.t / 3600_000) * 3600_000;
    const x = b.get(h) ?? { s: 0, n: 0 };
    x.s += p.v;
    x.n++;
    b.set(h, x);
  }
  return [...b.entries()].sort((a, z) => a[0] - z[0]).map(([h, x]) => [h, Math.round((x.s / x.n) * 1000) / 1000]);
}

const inside = ([x, y]: Pt, poly: Pt[]) => {
  let r = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i]!;
    const [xj, yj] = poly[j]!;
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) r = !r;
  }
  return r;
};
const zoneOf = (e: Element, zones: Zone[]) => zones.find((z) => inside([e.x, e.y], z.polygon))?.id ?? null;

const DAY = 86_400_000;
const ymd = (ms: number) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

async function experimentData(c: Ctx, site: Site, from: string, to: string) {
  const els = await db.select().from(elements).where(eq(elements.siteId, site.id));
  const bySensor = await elementSensors(els);
  const start = new Date(`${from}T00:00:00`);
  const end = new Date(Math.min(Date.now(), new Date(`${to}T00:00:00`).getTime() + DAY));
  const soilAndWeather = els.filter((e) => e.kind === "soil" || e.kind === "weather" || e.kind === "pressure");
  const refs = soilAndWeather.flatMap((e) => (bySensor.get(e.id) ?? []).map((s) => ({ e, s })));
  const failed = new Map<string, string>();
  const hist = refs.length ? await readSensors(c.orgSlug, refs.map(({ s }) => ({ sensorId: s.id, deviceId: s.deviceId, sensorType: s.type })), start, end, failed) : new Map<string, Point[]>();
  const series = refs.map(({ e, s }) => {
    const pts = hist.get(s.id) ?? [];
    const asPct = e.kind === "soil" && (s.type === "soil_moisture" || (s.type === "soil_moisture_raw" && e.config.calibration?.[s.id]));
    const cal = e.config.calibration?.[s.id];
    return {
      elementId: e.id,
      element: e.name,
      kind: e.kind,
      sensorId: s.id,
      type: asPct ? "soil_moisture" : s.type,
      raw: s.type,
      index: s.index,
      depth: e.config.depths?.[s.id] ?? null,
      zone: zoneOf(e, site.zones),
      points: hourly(cal && s.type === "soil_moisture_raw" ? pts.map((p) => ({ t: p.t, v: cal.a * p.v + cal.b })) : pts),
    };
  });
  // Water applied per day: each zone's hydrometer (zone.meter), else the hydrometers inside it.
  const meters = els.filter((e) => e.kind === "hydrometer" && e.deviceId);
  const days = meters.length ? await counterByDay(c.orgSlug, [...new Set(meters.map((m) => m.deviceId!))], "pulse_count", from, ymd(end.getTime() - 1)).catch(() => new Map()) : new Map();
  const water = meters.map((m) => {
    const byDay = days.get(m.deviceId!) as Map<string, number> | undefined;
    const zone = site.zones.find((z) => z.meter === m.id)?.id ?? zoneOf(m, site.zones);
    return { elementId: m.id, element: m.name, zone, days: Object.fromEntries([...(byDay ?? new Map<string, number>()).entries()].map(([d, p]) => [d, p * (m.config.litersPerPulse ?? 1)])) };
  });
  return { from, to, series, water, failed: Object.fromEntries(failed) };
}

// ── Routes ──────────────────────────────────────────────────────────────────────────────────────
const orgParams = t.Object({ org: t.String() });
const idParams = t.Object({ org: t.String(), id: t.String({ format: "uuid" }) });
const teamQ = t.Object({ team: t.Optional(t.String({ maxLength: 80 })) });
const DATE = "^\\d{4}-\\d{2}-\\d{2}$";
const experimentBody = t.Object({
  name: t.String({ minLength: 1, maxLength: 120 }),
  description: t.Optional(t.Union([t.String({ maxLength: 5000 }), t.Null()])),
  status: t.Optional(oneOf(EXPERIMENT_STATUSES)),
  startsOn: t.String({ pattern: DATE }),
  endsOn: t.Optional(t.Union([t.String({ pattern: DATE }), t.Null()])),
  treatments: t.Optional(
    t.Array(t.Object({ id: t.String({ maxLength: 64 }), name: t.String({ minLength: 1, maxLength: 80 }), zones: t.Array(t.String({ maxLength: 64 }), { maxItems: 100 }), description: t.Optional(t.String({ maxLength: 500 })) }), {
      maxItems: 20,
    }),
  ),
});

export const irrigationRoutes = new Elysia()
  .get(
    "/api/orgs/:org/irrigation",
    async ({ request, set, params, query }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const rows = (await db.select().from(sites).where(eq(sites.organizationId, c.orgId)).orderBy(asc(sites.sort), asc(sites.createdAt))).filter((s) => c.allowsItem(s));
      const counts = rows.length ? await db.select({ siteId: elements.siteId, kind: elements.kind }).from(elements).where(inArray(elements.siteId, rows.map((s) => s.id))) : [];
      const slugs = new Map((await db.select({ id: projects.id, slug: projects.slug }).from(projects).where(eq(projects.organizationId, c.orgId))).map((p) => [p.id, p.slug]));
      const choices = ownerChoices(c);
      return {
        team: c.team,
        canCreate: choices.org || choices.teams.size > 0,
        owners: { org: choices.org, teams: [...choices.teams].map((id) => ({ id, slug: slugs.get(id) ?? id })) },
        sites: rows.map((s) => {
          const r = itemRights(c, s);
          const kinds = counts.filter((x) => x.siteId === s.id).map((x) => x.kind);
          return {
            id: s.id,
            name: s.name,
            description: s.description,
            background: s.background,
            widthM: s.widthM,
            lengthM: s.lengthM,
            team: s.teamId ? (slugs.get(s.teamId) ?? null) : null,
            teamId: s.teamId,
            zones: s.zones.length,
            elements: Object.fromEntries([...new Set(kinds)].map((k) => [k, kinds.filter((x) => x === k).length])),
            canManage: r.manage,
            canOperate: r.operate,
          };
        }),
      };
    },
    { params: orgParams, query: teamQ, detail: { summary: "Irrigation sites (the caller's view)", tags: ["irrigation"] } },
  )
  // D93: the places an area can be (Smart Buildings' tree: outdoor areas first), for the new-site form
  .get(
    "/api/orgs/:org/irrigation/places",
    async ({ request, set, params, query }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const rows = await db
        .select({ id: assets.id, name: assets.asset_name, kind: assets.asset_type, ancestors: assets.ancestors })
        .from(assets)
        .where(and(eq(assets.organization_id, c.orgId), eq(assets.category, "place")));
      const byId = new Map(rows.map((r) => [r.id, r.name]));
      return rows
        .map((r) => ({ id: r.id, kind: r.kind, name: r.name, label: [...r.ancestors.map((a) => byId.get(a)).filter(Boolean), r.name].join(" › ") }))
        .sort((x, y) => Number(y.kind === "area") - Number(x.kind === "area") || x.label.localeCompare(y.label));
    },
    { params: orgParams, query: teamQ, detail: { summary: "Places an irrigation area can be (D93)", tags: ["irrigation"] } },
  )
  .post(
    "/api/orgs/:org/irrigation/sites",
    async ({ request, set, params, query, body }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const teamId = ownerFor(c, body.teamId);
      if (!mayOwn(c, teamId)) return fail(set, 403, "you can't create sites for that team");
      if (teamId && !(await db.select({ id: projects.id }).from(projects).where(and(eq(projects.id, teamId), eq(projects.organizationId, c.orgId)))).length) return fail(set, 400, "unknown team");
      // D93: the area is a place from Smart Buildings (an outdoor area, or any place); Irrigation doesn't create places
      const [place] = await db.select({ id: assets.id, category: assets.category }).from(assets).where(and(eq(assets.organization_id, c.orgId), eq(assets.id, body.placeId)));
      if (!place || place.category !== "place") return fail(set, 400, "pick the place this area is (Smart Buildings › an outdoor area or other place)");
      const row = await db.transaction(async (tx) => {
        const a = place;
        const [s] = await tx
          .insert(sites)
          .values({
            organizationId: c.orgId,
            teamId,
            name: body.name,
            description: body.description ?? null,
            background: body.background ?? "soccer",
            widthM: body.widthM ?? 105,
            lengthM: body.lengthM ?? 68,
            assetId: a!.id,
          })
          .returning();
        return s!;
      });
      set.status = 201;
      return row;
    },
    {
      params: orgParams,
      query: teamQ,
      body: t.Object({
        name: t.String({ minLength: 1, maxLength: 120 }),
        description: t.Optional(t.String({ maxLength: 2000 })),
        background: t.Optional(oneOf(SITE_BACKGROUNDS)),
        widthM: t.Optional(t.Number({ minimum: 1, maximum: 2000 })),
        lengthM: t.Optional(t.Number({ minimum: 1, maximum: 2000 })),
        teamId: t.Optional(t.Union([t.String({ format: "uuid" }), t.Null()])),
        // D93: the Smart Buildings place this area is
        placeId: t.String({ format: "uuid" }),
      }),
      detail: { summary: "Create an irrigation site on a place", tags: ["irrigation"] },
    },
  )
  .get(
    "/api/orgs/:org/irrigation/sites/:id",
    async ({ request, set, params, query }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const s = await siteOf(c, params.id);
      if (!s) return fail(set, 404, "site not found");
      const [els, exps, picker] = await Promise.all([
        db.select().from(elements).where(eq(elements.siteId, s.id)).orderBy(asc(elements.kind), asc(elements.name)),
        db.select().from(experiments).where(eq(experiments.siteId, s.id)).orderBy(desc(experiments.startsOn)),
        pickerDevices(c),
      ]);
      const { manage, operate, ...site } = s;
      return { site, canManage: manage, canOperate: operate, elements: els, experiments: exps, devices: picker };
    },
    { params: idParams, query: teamQ, detail: { summary: "A site: layout, elements, experiments, device picker", tags: ["irrigation"] } },
  )
  .patch(
    "/api/orgs/:org/irrigation/sites/:id",
    async ({ request, set, params, query, body }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const s = await siteOf(c, params.id);
      if (!s) return fail(set, 404, "site not found");
      if (!s.manage) return fail(set, 403, "only the site's managers can edit it");
      const [row] = await db
        .update(sites)
        .set({ ...(body.name ? { name: body.name } : {}), ...(body.description !== undefined ? { description: body.description } : {}), updatedAt: new Date() })
        .where(eq(sites.id, s.id))
        .returning();
      if (body.name && s.assetId) await db.update(assets).set({ asset_name: body.name, updated_at: new Date() }).where(and(eq(assets.id, s.assetId), eq(assets.asset_type, "field")));
      return row;
    },
    {
      params: idParams,
      query: teamQ,
      body: t.Object({ name: t.Optional(t.String({ minLength: 1, maxLength: 120 })), description: t.Optional(t.Union([t.String({ maxLength: 2000 }), t.Null()])) }),
      detail: { summary: "Rename / describe a site", tags: ["irrigation"] },
    },
  )
  .delete(
    "/api/orgs/:org/irrigation/sites/:id",
    async ({ request, set, params, query }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const s = await siteOf(c, params.id);
      if (!s) return fail(set, 404, "site not found");
      if (!s.manage) return fail(set, 403, "only the site's managers can delete it");
      const els = await db.select({ assetId: elements.assetId }).from(elements).where(eq(elements.siteId, s.id));
      await db.delete(sites).where(eq(sites.id, s.id));
      await dropOrphanAssets(c.orgId, els.map((e) => e.assetId).filter((x): x is string => !!x));
      if (s.assetId) await dropOrphanAssets(c.orgId, [s.assetId]);
      return { ok: true };
    },
    { params: idParams, query: teamQ, detail: { summary: "Delete a site (and the assets it created that nothing else uses)", tags: ["irrigation"] } },
  )
  .put(
    "/api/orgs/:org/irrigation/sites/:id/layout",
    async ({ request, set, params, query, body }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const s = await siteOf(c, params.id);
      if (!s) return fail(set, 404, "site not found");
      if (!s.manage) return fail(set, 403, "only the site's managers can edit its layout");
      const problem = await saveLayout(c, s, body);
      if (problem) return fail(set, 400, problem);
      return { ok: true, elements: await db.select().from(elements).where(eq(elements.siteId, s.id)) };
    },
    { params: idParams, query: teamQ, body: layoutBody, detail: { summary: "Save a site's whole layout", tags: ["irrigation"] } },
  )
  .get(
    "/api/orgs/:org/irrigation/sites/:id/live",
    async ({ request, set, params, query }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const s = await siteOf(c, params.id);
      if (!s) return fail(set, 404, "site not found");
      return live(c, s);
    },
    { params: idParams, query: teamQ, detail: { summary: "Latest readings of a site's elements", tags: ["irrigation"] } },
  )
  .post(
    "/api/orgs/:org/irrigation/sites/:id/experiments",
    async ({ request, set, params, query, body }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const s = await siteOf(c, params.id);
      if (!s) return fail(set, 404, "site not found");
      if (!s.manage) return fail(set, 403, "only the site's managers can plan experiments");
      if (body.endsOn && body.endsOn < body.startsOn) return fail(set, 400, "the end is before the start");
      const zoneIds = new Set(s.zones.map((z) => z.id));
      const [row] = await db
        .insert(experiments)
        .values({
          organizationId: c.orgId,
          siteId: s.id,
          name: body.name,
          description: body.description ?? null,
          status: body.status ?? "planned",
          startsOn: body.startsOn,
          endsOn: body.endsOn ?? null,
          treatments: (body.treatments ?? []).map((x) => ({ ...x, zones: x.zones.filter((z) => zoneIds.has(z)) })),
          createdBy: c.userId,
        })
        .returning();
      set.status = 201;
      return row;
    },
    { params: idParams, query: teamQ, body: experimentBody, detail: { summary: "Plan an experiment on a site", tags: ["irrigation"] } },
  )
  .patch(
    "/api/orgs/:org/irrigation/experiments/:id",
    async ({ request, set, params, query, body }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const [x] = await db.select().from(experiments).where(and(eq(experiments.id, params.id), eq(experiments.organizationId, c.orgId)));
      const s = x && (await siteOf(c, x.siteId));
      if (!x || !s) return fail(set, 404, "experiment not found");
      if (!s.manage) return fail(set, 403, "only the site's managers can edit experiments");
      const startsOn = body.startsOn ?? x.startsOn;
      const endsOn = body.endsOn !== undefined ? body.endsOn : x.endsOn;
      if (endsOn && endsOn < startsOn) return fail(set, 400, "the end is before the start");
      const zoneIds = new Set(s.zones.map((z) => z.id));
      const [row] = await db
        .update(experiments)
        .set({
          ...(body.name ? { name: body.name } : {}),
          ...(body.description !== undefined ? { description: body.description } : {}),
          ...(body.status ? { status: body.status } : {}),
          startsOn,
          endsOn,
          ...(body.treatments ? { treatments: body.treatments.map((tr) => ({ ...tr, zones: tr.zones.filter((z) => zoneIds.has(z)) })) } : {}),
        })
        .where(eq(experiments.id, x.id))
        .returning();
      return row;
    },
    { params: idParams, query: teamQ, body: t.Partial(experimentBody), detail: { summary: "Edit an experiment", tags: ["irrigation"] } },
  )
  .delete(
    "/api/orgs/:org/irrigation/experiments/:id",
    async ({ request, set, params, query }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const [x] = await db.select().from(experiments).where(and(eq(experiments.id, params.id), eq(experiments.organizationId, c.orgId)));
      const s = x && (await siteOf(c, x.siteId));
      if (!x || !s) return fail(set, 404, "experiment not found");
      if (!s.manage) return fail(set, 403, "only the site's managers can delete experiments");
      await db.delete(experiments).where(eq(experiments.id, x.id));
      return { ok: true };
    },
    { params: idParams, query: teamQ, detail: { summary: "Delete an experiment and its log", tags: ["irrigation"] } },
  )
  .get(
    "/api/orgs/:org/irrigation/experiments/:id/data",
    async ({ request, set, params, query }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const [x] = await db.select().from(experiments).where(and(eq(experiments.id, params.id), eq(experiments.organizationId, c.orgId)));
      const s = x && (await siteOf(c, x.siteId));
      if (!x || !s) return fail(set, 404, "experiment not found");
      const today = ymd(Date.now());
      // Default range: the experiment's last 30 days (up to today); at most 120 days per read.
      const to = query.to ?? (x.endsOn && x.endsOn < today ? x.endsOn : today);
      const from = query.from ?? [x.startsOn, ymd(new Date(`${to}T00:00:00`).getTime() - 29 * DAY)].sort().at(-1)!;
      if (from > to) return fail(set, 400, "from is after to");
      if (new Date(`${to}T00:00:00`).getTime() - new Date(`${from}T00:00:00`).getTime() > 120 * DAY) return fail(set, 400, "at most 120 days at a time");
      const [data, notes] = await Promise.all([
        experimentData(c, s, from, to),
        db.select().from(experimentNotes).where(eq(experimentNotes.experimentId, x.id)).orderBy(desc(experimentNotes.at)),
      ]);
      return { ...data, notes };
    },
    {
      params: idParams,
      query: t.Object({ team: t.Optional(t.String({ maxLength: 80 })), from: t.Optional(t.String({ pattern: DATE })), to: t.Optional(t.String({ pattern: DATE })) }),
      detail: { summary: "An experiment's data: hourly soil/weather series, daily water per zone, the field log", tags: ["irrigation"] },
    },
  )
  .post(
    "/api/orgs/:org/irrigation/experiments/:id/notes",
    async ({ request, set, params, query, body }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const [x] = await db.select().from(experiments).where(and(eq(experiments.id, params.id), eq(experiments.organizationId, c.orgId)));
      const s = x && (await siteOf(c, x.siteId));
      if (!x || !s) return fail(set, 404, "experiment not found");
      if (!s.operate) return fail(set, 403, "only the site's team and operators can write the log");
      const zoneIds = new Set(s.zones.map((z) => z.id));
      const [row] = await db
        .insert(experimentNotes)
        .values({
          organizationId: c.orgId,
          experimentId: x.id,
          at: body.at ? new Date(body.at) : new Date(),
          kind: body.kind,
          text: body.text,
          amount: body.amount ?? null,
          unit: body.unit ?? null,
          zones: (body.zones ?? []).filter((z) => zoneIds.has(z)),
          createdBy: c.userId,
        })
        .returning();
      set.status = 201;
      return row;
    },
    {
      params: idParams,
      query: teamQ,
      body: t.Object({
        at: t.Optional(t.String({ format: "date-time" })),
        kind: oneOf(NOTE_KINDS),
        text: t.String({ minLength: 1, maxLength: 2000 }),
        amount: t.Optional(t.Union([t.Number(), t.Null()])),
        unit: t.Optional(t.Union([t.String({ maxLength: 20 }), t.Null()])),
        zones: t.Optional(t.Array(t.String({ maxLength: 64 }), { maxItems: 100 })),
      }),
      detail: { summary: "Add to an experiment's field log", tags: ["irrigation"] },
    },
  )
  .delete(
    "/api/orgs/:org/irrigation/notes/:id",
    async ({ request, set, params, query }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const [n] = await db.select().from(experimentNotes).where(and(eq(experimentNotes.id, params.id), eq(experimentNotes.organizationId, c.orgId)));
      const [x] = n ? await db.select().from(experiments).where(eq(experiments.id, n.experimentId)) : [];
      const s = x && (await siteOf(c, x.siteId));
      if (!n || !s) return fail(set, 404, "note not found");
      if (!s.manage && n.createdBy !== c.userId) return fail(set, 403, "only its author and the site's managers can delete a note");
      await db.delete(experimentNotes).where(eq(experimentNotes.id, n.id));
      return { ok: true };
    },
    { params: idParams, query: teamQ, detail: { summary: "Delete a field log entry", tags: ["irrigation"] } },
  );

// For tests.
export const _test = { inside, increase, hourly, UUID };
