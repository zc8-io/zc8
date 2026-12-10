// Engine test bench API (DECISIONS.md D38) -- one org app since D43: every bench is the org's,
// usually run by a team (benches.team_id; null = the org's). Every app user sees every bench; with
// ?team={slug} the view narrows to that team's grant (projects.team_apps scope: org | owned | items).
// Per bench (benchRights): org owners/admins, the owning team's leads and teams granted "manager"
// over it manage it; its team's members and teams granted "operator" start, stop and annotate runs.
// The bench PC itself opens/closes runs with its device token (zd1_), so a test starting on the
// bench starts the run here.
//
//   GET    /api/orgs/:org/testbench?team=                       benches (+ devices, running run, rights), engines, devices
//   POST   /api/orgs/:org/testbench/benches                     { name, code?, description?, teamId? }   (+ its asset)
//   PATCH  /api/orgs/:org/testbench/benches/:id                 { name?, code?, description?, sort?, teamId? }
//   DELETE /api/orgs/:org/testbench/benches/:id
//   PUT    /api/orgs/:org/testbench/benches/:id/devices         { devices: [{ deviceId, role, label? }] }
//   GET    /api/orgs/:org/testbench/benches/:id/live            latest reading of every bench channel
//   POST   /api/orgs/:org/testbench/engines                     { manufacturer, model, serial?, description?, teamId? }
//   PATCH  /api/orgs/:org/testbench/engines/:id
//   GET    /api/orgs/:org/testbench/runs?bench=&engine=          runs, newest first
//   POST   /api/orgs/:org/testbench/runs                        { benchId, engineId?, name, procedure?, benchParams?, ambient? }  start
//   PATCH  /api/orgs/:org/testbench/runs/:id                    { name?, procedure?, engineId?, notes?, benchParams?, ambient? }
//   POST   /api/orgs/:org/testbench/runs/:id/stop               { status: completed | aborted }
//   GET    /api/orgs/:org/testbench/runs/:id/channels           channels per bench device in the run's window
//   GET    /api/orgs/:org/testbench/runs/:id/series             ?device=&channel=&points=  min/mean/max buckets
// Bench PC (Authorization: Bearer zd1_{device}_{secret}; the device must be a "bench" device of a bench):
//   POST   /api/testbench/agent/runs/start                            { name, procedure?, engine?: { manufacturer, model, serial? }, benchParams?, ambient? }
//   POST   /api/testbench/agent/runs/stop                             { status?: completed | aborted }
import { registerEquipment } from "../places/register";
import { Elysia, t } from "elysia";
import { createHash, timingSafeEqual } from "node:crypto";
import { and, asc, desc, eq, inArray, isNull } from "drizzle-orm";
import { roleRank, subjectToken } from "@zc8/types";
import { db, ownerDb } from "../db/client";
import { projects } from "../db/projects/schema";
import { assets, deviceCredentials, devices, sensors } from "../db/schema";
import { type BenchDeviceRole, benchDevices, benches, engines, runs } from "../db/testbench/schema";
import { isDenied, resolveAccess } from "../access/guard";
import { appView, isDeniedView, itemRights, mayOwn, ownerChoices, type AppView } from "../access/app-view";
import { latestValues } from "../energy/overview";
import { canChannels, runSeries } from "../testbench/series";

type Set = { status?: number | string };
const fail = (set: Set, status: number, error: string) => {
  set.status = status;
  return { error };
};

async function access(request: Request, set: Set, orgSlug: string, teamSlug?: string) {
  const a = await resolveAccess(request, ["testbench"], { orgParam: "org" }, { org: orgSlug });
  if (isDenied(a)) return fail(set, a.status, a.error);
  const v = await appView(a, "testbench", teamSlug);
  if (isDeniedView(v)) return fail(set, v.status, v.error);
  return v;
}
type Ctx = AppView;
const MANAGE = "only org owners/admins, the bench team's leads and teams that manage it can change it";
const RUN = "only the bench's team and teams that operate it can run tests on it";

const benchRights = (c: Ctx, b: { id: string; teamId: string | null }) => {
  const r = itemRights(c, b);
  return { manage: r.manage, run: r.operate };
};
// Engines: the same rule over the engine's owning team (no per-item grants).
const engineManage = (c: Ctx, e: { teamId: string | null }) =>
  c.orgAdmin || (!!e.teamId && c.rights.lead.has(e.teamId)) || c.grants.some((g) => roleRank(g.role) >= roleRank("manager") && (g.scope.kind === "org" || (g.scope.kind === "owned" && e.teamId === g.teamId)));

const slugify = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48) || "asset";

// The asset of a bench or an engine (slugs are unique per org: suffix until free).
async function newAsset(orgId: string, teamId: string | null, name: string, type: "test_bench" | "engine") {
  // D93: benches and engines are equipment -- the one way in gives them an Inventory item
  const row = await db.transaction((tx) => registerEquipment(tx, { orgId, teamId, name, type, via: "testbench" }));
  return row.id;
}

// A bench this view shows (a team view: only its grant's), with the caller's rights on it.
async function benchOf(c: Ctx, id: string) {
  const [b] = await db.select().from(benches).where(and(eq(benches.id, id), eq(benches.organizationId, c.orgId)));
  return b && c.allowsItem(b) ? { ...b, ...benchRights(c, b) } : undefined;
}

async function runOf(c: Ctx, id: string) {
  const [r] = await db.select().from(runs).where(and(eq(runs.id, id), eq(runs.organizationId, c.orgId)));
  const b = r && (await benchOf(c, r.benchId));
  return r && b ? { ...r, bench: b } : undefined;
}

// Start a run on a bench (one running run per bench: the unique index refuses a second).
async function startRun(v: { orgId: string; teamId: string | null; benchId: string; engineId: string | null; name: string; procedure?: string | null; benchParams?: Record<string, unknown>; ambient?: Record<string, unknown>; source: "pc" | "manual"; startedBy: string | null }, dbx = db) {
  try {
    const [row] = await dbx
      .insert(runs)
      .values({ organizationId: v.orgId, teamId: v.teamId, benchId: v.benchId, engineId: v.engineId, name: v.name, procedure: v.procedure ?? null, benchParams: v.benchParams ?? {}, ambient: v.ambient ?? {}, source: v.source, startedBy: v.startedBy })
      .returning();
    return row!;
  } catch (err) {
    // drizzle wraps the driver error: the Postgres code is on its cause (23505 = the one-running index).
    if ((err as { cause?: { errno?: string } } | null)?.cause?.errno === "23505") return null;
    throw err;
  }
}

const params = t.Object({ org: t.String() });
const idParams = t.Object({ org: t.String(), id: t.String({ format: "uuid" }) });
const teamQ = t.Object({ team: t.Optional(t.String({ maxLength: 80 })) });
const JSONMAP = t.Record(t.String(), t.Any());

const BENCH_BODY = { name: t.String({ minLength: 1, maxLength: 80 }), code: t.Optional(t.String({ maxLength: 20 })), description: t.Optional(t.String({ maxLength: 500 })) };
const ENGINE_BODY = { manufacturer: t.String({ minLength: 1, maxLength: 80 }), model: t.String({ minLength: 1, maxLength: 80 }), serial: t.Optional(t.String({ maxLength: 80 })), description: t.Optional(t.String({ maxLength: 500 })) };
const owner = t.Optional(t.Union([t.String({ format: "uuid" }), t.Null()]));
const engineName = (e: { manufacturer: string; model: string; serial: string | null }) => `${e.manufacturer} ${e.model}${e.serial ? ` #${e.serial}` : ""}`;

export const testbenchRoutes = new Elysia()
  .get(
    "/api/orgs/:org/testbench",
    async ({ request, set, params, query }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const [allBenches, es, running, devRows, teamRows] = await Promise.all([
        db.select().from(benches).where(eq(benches.organizationId, c.orgId)).orderBy(asc(benches.sort), asc(benches.name)),
        db.select().from(engines).where(eq(engines.organizationId, c.orgId)).orderBy(asc(engines.manufacturer), asc(engines.model)),
        db.select().from(runs).where(and(eq(runs.organizationId, c.orgId), eq(runs.status, "running"))),
        db
          .select({ id: devices.id, model: devices.device_model, devEui: devices.dev_eui, mac: devices.mac_address, serial: devices.serial_number, team_id: devices.team_id, visibility: devices.visibility })
          .from(devices)
          .where(eq(devices.organization_id, c.orgId)),
        db.select({ id: projects.id, slug: projects.slug }).from(projects).where(eq(projects.organizationId, c.orgId)),
      ]);
      const bs = allBenches.filter((b) => c.allowsItem(b));
      const links = bs.length ? await db.select().from(benchDevices).where(inArray(benchDevices.benchId, bs.map((b) => b.id))) : [];
      const dev = new Map(devRows.map((d) => [d.id, d]));
      const label = (id: string) => {
        const d = dev.get(id);
        return d ? `${d.model.toUpperCase()} · ${d.devEui ?? d.mac ?? d.serial ?? d.id.slice(0, 8)}` : id.slice(0, 8);
      };
      const slugOf = new Map(teamRows.map((tm) => [tm.id, tm.slug]));
      const choices = ownerChoices(c);
      return {
        team: c.team,
        role: c.role,
        canCreate: c.orgAdmin || choices.org || choices.teams.size > 0,
        owners: { org: c.orgAdmin || choices.org, teams: teamRows.filter((tm) => c.orgAdmin || choices.teams.has(tm.id)).map((tm) => ({ id: tm.id, slug: tm.slug })) },
        benches: bs.map((b) => {
          const r = benchRights(c, b);
          return {
            ...b,
            team: b.teamId ? (slugOf.get(b.teamId) ?? null) : null,
            canManage: r.manage,
            canRun: r.run,
            devices: links.filter((l) => l.benchId === b.id).map((l) => ({ deviceId: l.deviceId, role: l.role, label: l.label, device: label(l.deviceId) })),
            run: running.find((x) => x.benchId === b.id) ?? null,
          };
        }),
        engines: es.map((e) => ({ ...e, team: e.teamId ? (slugOf.get(e.teamId) ?? null) : null, canManage: engineManage(c, e) })),
        // What a bench can be wired to: the devices this caller sees (restricted ones of other teams stay out).
        devices: devRows.filter((d) => c.sees(d)).map((d) => ({ id: d.id, label: label(d.id) })),
      };
    },
    { params, query: teamQ, detail: { summary: "Test benches and engines (the caller's view)", tags: ["testbench"] } },
  )
  .post(
    "/api/orgs/:org/testbench/benches",
    async ({ request, set, params, query, body }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const teamId = body.teamId !== undefined ? body.teamId : (c.team?.id ?? null);
      if (!mayOwn(c, teamId)) return fail(set, 403, MANAGE);
      const assetId = await newAsset(c.orgId, teamId, body.name, "test_bench");
      const [row] = await db.insert(benches).values({ organizationId: c.orgId, teamId, assetId, name: body.name, code: body.code ?? null, description: body.description ?? null }).returning();
      set.status = 201;
      return row;
    },
    { params, query: teamQ, body: t.Object({ ...BENCH_BODY, teamId: owner }), detail: { summary: "Add a test bench", tags: ["testbench"] } },
  )
  .patch(
    "/api/orgs/:org/testbench/benches/:id",
    async ({ request, set, params, query, body }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const b = await benchOf(c, params.id);
      if (!b) return fail(set, 404, "bench not found");
      if (!b.manage || (body.teamId !== undefined && !mayOwn(c, body.teamId))) return fail(set, 403, MANAGE);
      const [row] = await db.update(benches).set(body).where(eq(benches.id, b.id)).returning();
      if (body.name || body.teamId !== undefined) await db.update(assets).set({ ...(body.name ? { asset_name: body.name } : {}), ...(body.teamId !== undefined ? { team_id: body.teamId } : {}) }).where(eq(assets.id, b.assetId));
      return row;
    },
    {
      params: idParams,
      query: teamQ,
      body: t.Object({ name: t.Optional(t.String({ minLength: 1, maxLength: 80 })), code: t.Optional(t.Nullable(t.String({ maxLength: 20 }))), description: t.Optional(t.Nullable(t.String({ maxLength: 500 }))), sort: t.Optional(t.Integer()), teamId: owner }),
      detail: { summary: "Edit a test bench (or give it to another team)", tags: ["testbench"] },
    },
  )
  .delete(
    "/api/orgs/:org/testbench/benches/:id",
    async ({ request, set, params, query }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const b = await benchOf(c, params.id);
      if (!b) return fail(set, 404, "bench not found");
      if (!b.manage) return fail(set, 403, MANAGE);
      // Runs go with the bench (their data stays in InfluxDB); the asset stays in the registry.
      await db.delete(benches).where(eq(benches.id, b.id));
      return { ok: true };
    },
    { params: idParams, query: teamQ, detail: { summary: "Remove a test bench (and its runs)", tags: ["testbench"] } },
  )
  .put(
    "/api/orgs/:org/testbench/benches/:id/devices",
    async ({ request, set, params, query, body }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const b = await benchOf(c, params.id);
      if (!b) return fail(set, 404, "bench not found");
      if (!b.manage) return fail(set, 403, MANAGE);
      const ids = [...new Set(body.devices.map((d) => d.deviceId))];
      const found = ids.length ? await db.select({ id: devices.id, team_id: devices.team_id, visibility: devices.visibility }).from(devices).where(and(eq(devices.organization_id, c.orgId), inArray(devices.id, ids))) : [];
      if (found.length !== ids.length || found.some((d) => !c.sees(d))) return fail(set, 400, "unknown device");
      const linked = ids.length ? await db.select({ benchId: benchDevices.benchId }).from(benchDevices).where(inArray(benchDevices.deviceId, ids)) : [];
      if (linked.some((o) => o.benchId !== b.id)) return fail(set, 409, "a device can belong to one bench only");
      await db.delete(benchDevices).where(eq(benchDevices.benchId, b.id));
      if (body.devices.length)
        await db.insert(benchDevices).values(body.devices.map((d) => ({ organizationId: c.orgId, benchId: b.id, deviceId: d.deviceId, role: d.role as BenchDeviceRole, label: d.label ?? null })));
      // Mount them on the bench asset, so the registry and the map know where they are.
      if (ids.length) await db.update(devices).set({ asset_id: b.assetId }).where(and(eq(devices.organization_id, c.orgId), inArray(devices.id, ids)));
      return { ok: true };
    },
    {
      params: idParams,
      query: teamQ,
      body: t.Object({ devices: t.Array(t.Object({ deviceId: t.String({ format: "uuid" }), role: t.Union([t.Literal("bench"), t.Literal("can")]), label: t.Optional(t.String({ maxLength: 60 })) }), { maxItems: 50 }) }),
      detail: { summary: "The devices of a bench", tags: ["testbench"] },
    },
  )
  .get(
    "/api/orgs/:org/testbench/benches/:id/live",
    async ({ request, set, params, query }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const b = await benchOf(c, params.id);
      if (!b) return fail(set, 404, "bench not found");
      const links = await db.select().from(benchDevices).where(and(eq(benchDevices.benchId, b.id), eq(benchDevices.role, "bench")));
      if (!links.length) return { devices: [] };
      const ids = links.map((l) => l.deviceId);
      const types = [...new Set((await db.select({ type: sensors.sensor_type }).from(sensors).where(inArray(sensors.device_id, ids))).map((r) => r.type))];
      const latest = types.length ? await latestValues(c.orgSlug, ids, types, new Date()) : new Map();
      return {
        devices: ids.map((id) => ({
          deviceId: id,
          values: [...(latest.get(id) ?? new Map()).entries()].map(([type, x]) => ({ type, v: x.v, t: x.t })).sort((p, q) => p.type.localeCompare(q.type)),
        })),
      };
    },
    { params: idParams, query: teamQ, detail: { summary: "Latest reading of a bench's channels", tags: ["testbench"] } },
  )
  .post(
    "/api/orgs/:org/testbench/engines",
    async ({ request, set, params, query, body }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const teamId = body.teamId !== undefined ? body.teamId : (c.team?.id ?? null);
      if (!mayOwn(c, teamId)) return fail(set, 403, MANAGE);
      const assetId = await newAsset(c.orgId, teamId, engineName({ ...body, serial: body.serial ?? null }), "engine");
      const [row] = await db.insert(engines).values({ organizationId: c.orgId, teamId, assetId, manufacturer: body.manufacturer, model: body.model, serial: body.serial ?? null, description: body.description ?? null }).returning();
      set.status = 201;
      return row;
    },
    { params, query: teamQ, body: t.Object({ ...ENGINE_BODY, teamId: owner }), detail: { summary: "Add an engine", tags: ["testbench"] } },
  )
  .patch(
    "/api/orgs/:org/testbench/engines/:id",
    async ({ request, set, params, query, body }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const [e] = await db.select().from(engines).where(and(eq(engines.id, params.id), eq(engines.organizationId, c.orgId)));
      if (!e) return fail(set, 404, "engine not found");
      if (!engineManage(c, e)) return fail(set, 403, MANAGE);
      const [row] = await db.update(engines).set(body).where(eq(engines.id, e.id)).returning();
      await db.update(assets).set({ asset_name: engineName(row!) }).where(eq(assets.id, e.assetId));
      return row;
    },
    {
      params: idParams,
      query: teamQ,
      body: t.Object({ manufacturer: t.Optional(t.String({ minLength: 1, maxLength: 80 })), model: t.Optional(t.String({ minLength: 1, maxLength: 80 })), serial: t.Optional(t.Nullable(t.String({ maxLength: 80 }))), description: t.Optional(t.Nullable(t.String({ maxLength: 500 }))) }),
      detail: { summary: "Edit an engine", tags: ["testbench"] },
    },
  )
  .get(
    "/api/orgs/:org/testbench/runs",
    async ({ request, set, params, query }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const shown = (await db.select().from(benches).where(eq(benches.organizationId, c.orgId))).filter((b) => c.allowsItem(b)).map((b) => b.id);
      if (!shown.length || (query.bench && !shown.includes(query.bench))) return [];
      const conds = [eq(runs.organizationId, c.orgId), inArray(runs.benchId, query.bench ? [query.bench] : shown)];
      if (query.engine) conds.push(eq(runs.engineId, query.engine));
      return db.select().from(runs).where(and(...conds)).orderBy(desc(runs.startedAt)).limit(200);
    },
    { params, query: t.Object({ bench: t.Optional(t.String({ format: "uuid" })), engine: t.Optional(t.String({ format: "uuid" })), team: t.Optional(t.String({ maxLength: 80 })) }), detail: { summary: "Test runs", tags: ["testbench"] } },
  )
  .post(
    "/api/orgs/:org/testbench/runs",
    async ({ request, set, params, query, body }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const b = await benchOf(c, body.benchId);
      if (!b) return fail(set, 404, "bench not found");
      if (!b.run) return fail(set, 403, RUN);
      if (body.engineId) {
        const [e] = await db.select({ id: engines.id }).from(engines).where(and(eq(engines.id, body.engineId), eq(engines.organizationId, c.orgId)));
        if (!e) return fail(set, 400, "unknown engine");
      }
      const row = await startRun({ orgId: c.orgId, teamId: b.teamId, benchId: b.id, engineId: body.engineId ?? null, name: body.name, procedure: body.procedure, benchParams: body.benchParams, ambient: body.ambient, source: "manual", startedBy: c.userId });
      if (!row) return fail(set, 409, "this bench already has a run in progress");
      set.status = 201;
      return row;
    },
    {
      params,
      query: teamQ,
      body: t.Object({ benchId: t.String({ format: "uuid" }), engineId: t.Optional(t.Nullable(t.String({ format: "uuid" }))), name: t.String({ minLength: 1, maxLength: 120 }), procedure: t.Optional(t.String({ maxLength: 120 })), benchParams: t.Optional(JSONMAP), ambient: t.Optional(JSONMAP) }),
      detail: { summary: "Start a test run", tags: ["testbench"] },
    },
  )
  .patch(
    "/api/orgs/:org/testbench/runs/:id",
    async ({ request, set, params, query, body }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const r = await runOf(c, params.id);
      if (!r) return fail(set, 404, "run not found");
      if (!r.bench.run) return fail(set, 403, RUN);
      if (body.engineId) {
        const [e] = await db.select({ id: engines.id }).from(engines).where(and(eq(engines.id, body.engineId), eq(engines.organizationId, c.orgId)));
        if (!e) return fail(set, 400, "unknown engine");
      }
      const [row] = await db.update(runs).set(body).where(eq(runs.id, r.id)).returning();
      return row;
    },
    {
      params: idParams,
      query: teamQ,
      body: t.Object({ name: t.Optional(t.String({ minLength: 1, maxLength: 120 })), procedure: t.Optional(t.Nullable(t.String({ maxLength: 120 }))), engineId: t.Optional(t.Nullable(t.String({ format: "uuid" }))), notes: t.Optional(t.Nullable(t.String({ maxLength: 5000 }))), benchParams: t.Optional(JSONMAP), ambient: t.Optional(JSONMAP) }),
      detail: { summary: "Edit a test run", tags: ["testbench"] },
    },
  )
  .post(
    "/api/orgs/:org/testbench/runs/:id/stop",
    async ({ request, set, params, query, body }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const r = await runOf(c, params.id);
      if (!r) return fail(set, 404, "run not found");
      if (!r.bench.run) return fail(set, 403, RUN);
      if (r.status !== "running") return fail(set, 409, "this run already ended");
      const [row] = await db.update(runs).set({ status: body.status, endedAt: new Date() }).where(eq(runs.id, r.id)).returning();
      return row;
    },
    { params: idParams, query: teamQ, body: t.Object({ status: t.Union([t.Literal("completed"), t.Literal("aborted")]) }), detail: { summary: "End a test run", tags: ["testbench"] } },
  )
  .get(
    "/api/orgs/:org/testbench/runs/:id/channels",
    async ({ request, set, params, query }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const r = await runOf(c, params.id);
      if (!r) return fail(set, 404, "run not found");
      const links = await db.select().from(benchDevices).where(eq(benchDevices.benchId, r.benchId));
      const to = (r.endedAt ?? new Date()).getTime();
      const out = [];
      for (const l of links) {
        const channels =
          l.role === "can" ? await canChannels(c.orgSlug, l.deviceId, r.startedAt.getTime(), to) : (await db.select({ type: sensors.sensor_type }).from(sensors).where(eq(sensors.device_id, l.deviceId))).map((x) => x.type).sort();
        out.push({ deviceId: l.deviceId, role: l.role, label: l.label, channels });
      }
      return { from: r.startedAt, to: new Date(to), devices: out };
    },
    { params: idParams, query: teamQ, detail: { summary: "Channels of a run", tags: ["testbench"] } },
  )
  .get(
    "/api/orgs/:org/testbench/runs/:id/series",
    async ({ request, set, params, query }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const r = await runOf(c, params.id);
      if (!r) return fail(set, 404, "run not found");
      const [l] = await db.select().from(benchDevices).where(and(eq(benchDevices.benchId, r.benchId), eq(benchDevices.deviceId, query.device)));
      if (!l) return fail(set, 404, "that device isn't on this bench");
      const runTo = (r.endedAt ?? new Date()).getTime();
      // An optional zoom window inside the run.
      const from = Math.max(r.startedAt.getTime(), query.from ? Date.parse(query.from) : 0);
      const to = Math.min(runTo, query.to ? Date.parse(query.to) : runTo);
      if (!(to > from)) return fail(set, 400, "empty window");
      return runSeries(c.orgSlug, { deviceId: l.deviceId, role: l.role, sensorType: query.channel, from, to, points: Number(query.points ?? 800) });
    },
    {
      params: idParams,
      query: t.Object({ device: t.String({ format: "uuid" }), channel: t.String({ pattern: "^[a-z0-9_]{1,64}$" }), points: t.Optional(t.String({ pattern: "^\\d{2,4}$" })), from: t.Optional(t.String()), to: t.Optional(t.String()), team: t.Optional(t.String({ maxLength: 80 })) }),
      detail: { summary: "One channel of a run, reduced to min/mean/max buckets", tags: ["testbench"] },
    },
  )
  // ---------------------------------------------------------------- the bench PC (device token)
  .post(
    "/api/testbench/agent/runs/start",
    async ({ request, set, body }) => {
      const a = await agent(request);
      if (!a) return fail(set, 401, "a bench device token is required");
      {
        let engineId: string | null = null;
        if (body.engine) {
          const conds = [eq(engines.organizationId, a.bench.organizationId), a.bench.teamId ? eq(engines.teamId, a.bench.teamId) : isNull(engines.teamId), eq(engines.manufacturer, body.engine.manufacturer), eq(engines.model, body.engine.model)];
          conds.push(body.engine.serial ? eq(engines.serial, body.engine.serial) : isNull(engines.serial));
          const [e] = await ownerDb.select({ id: engines.id }).from(engines).where(and(...conds));
          if (e) engineId = e.id;
          else {
            // A new engine the PC announced: create it (and its asset) in the bench's team.
            const name = `${body.engine.manufacturer} ${body.engine.model}${body.engine.serial ? ` #${body.engine.serial}` : ""}`;
            const assetId = await newAssetOwner(a.bench.organizationId, a.bench.teamId, name);
            const [row] = await ownerDb.insert(engines).values({ organizationId: a.bench.organizationId, teamId: a.bench.teamId, assetId, manufacturer: body.engine.manufacturer, model: body.engine.model, serial: body.engine.serial ?? null }).returning({ id: engines.id });
            engineId = row!.id;
          }
        }
        const row = await startRun({ orgId: a.bench.organizationId, teamId: a.bench.teamId, benchId: a.bench.id, engineId, name: body.name, procedure: body.procedure, benchParams: body.benchParams, ambient: body.ambient, source: "pc", startedBy: null }, ownerDb);
        if (!row) return fail(set, 409, "this bench already has a run in progress");
        set.status = 201;
        return { runId: row.id, benchId: a.bench.id, engineId };
      }
    },
    {
      body: t.Object({
        name: t.String({ minLength: 1, maxLength: 120 }),
        procedure: t.Optional(t.String({ maxLength: 120 })),
        engine: t.Optional(t.Object({ manufacturer: t.String({ minLength: 1, maxLength: 80 }), model: t.String({ minLength: 1, maxLength: 80 }), serial: t.Optional(t.String({ maxLength: 80 })) })),
        benchParams: t.Optional(JSONMAP),
        ambient: t.Optional(JSONMAP),
      }),
      detail: { summary: "Bench PC: a test started", tags: ["testbench"] },
    },
  )
  .post(
    "/api/testbench/agent/runs/stop",
    async ({ request, set, body }) => {
      const a = await agent(request);
      if (!a) return fail(set, 401, "a bench device token is required");
      const [row] = await ownerDb
        .update(runs)
        .set({ status: body.status ?? "completed", endedAt: new Date() })
        .where(and(eq(runs.benchId, a.bench.id), eq(runs.status, "running")))
        .returning({ id: runs.id });
      if (!row) return fail(set, 409, "no run in progress on this bench");
      return { runId: row.id };
    },
    { body: t.Object({ status: t.Optional(t.Union([t.Literal("completed"), t.Literal("aborted")])) }), detail: { summary: "Bench PC: the test ended", tags: ["testbench"] } },
  );

// The bench PC's device token -> its bench. Owner pool: no session/org yet; everything below is
// filtered by the device the token proves.
async function agent(request: Request) {
  const header = request.headers.get("authorization") ?? "";
  if (!header.startsWith("Bearer zd1_")) return null;
  const [, tokenDevice, secret] = header.slice(7).split("_");
  if (!tokenDevice || !secret || !/^[0-9a-f]{32}$/.test(tokenDevice)) return null;
  const id = `${tokenDevice.slice(0, 8)}-${tokenDevice.slice(8, 12)}-${tokenDevice.slice(12, 16)}-${tokenDevice.slice(16, 20)}-${tokenDevice.slice(20)}`;
  const [d] = await ownerDb
    .select({ id: devices.id, allow: devices.allow, sha: deviceCredentials.secret_sha256, active: deviceCredentials.active })
    .from(devices)
    .innerJoin(deviceCredentials, eq(deviceCredentials.device_id, devices.id))
    .where(eq(devices.id, id));
  if (!d?.active || !d.allow || subjectToken(d.id) !== tokenDevice) return null;
  const got = Buffer.from(createHash("sha256").update(secret).digest("hex"));
  if (got.length !== d.sha.length || !timingSafeEqual(got, Buffer.from(d.sha))) return null;
  const [link] = await ownerDb.select({ benchId: benchDevices.benchId }).from(benchDevices).where(and(eq(benchDevices.deviceId, d.id), eq(benchDevices.role, "bench")));
  if (!link) return null;
  const [bench] = await ownerDb.select().from(benches).where(eq(benches.id, link.benchId));
  return bench ? { deviceId: d.id, bench } : null;
}

async function newAssetOwner(orgId: string, teamId: string | null, name: string) {
  // the test-bench agent's path (no session): owner connection, same one way in (D93)
  const row = await ownerDb.transaction((tx) => registerEquipment(tx, { orgId, teamId, name, type: "engine", via: "testbench" }));
  return row.id;
}
