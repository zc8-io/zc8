// Industry Process API (DECISIONS.md D35) -- one org app since D43: every production line is the
// org's, usually run by a team (manufacturing.lines.team_id; null = the org's). Every app user sees every
// line (?team= narrows to that team's grant); per line (itemRights) org owners/admins, the owning
// team's leads and teams granted "manager" over it edit it.
//
//   GET    /api/orgs/:org/manufacturing?team=                 lines + steps, blocks (assets), devices
//   GET    /api/orgs/:org/manufacturing/live                  latest readings of those devices + derived block state
//   POST   /api/orgs/:org/manufacturing/lines                 { name, description?, teamId? }
//   PATCH  /api/orgs/:org/manufacturing/lines/:id             { name?, description? }
//   DELETE /api/orgs/:org/manufacturing/lines/:id
//   PUT    /api/orgs/:org/manufacturing/lines/order           { ids }        order of the lines
//   PUT    /api/orgs/:org/manufacturing/lines/:id/steps       { assetIds }   the line's blocks, in order (drag and drop)
//   POST   /api/orgs/:org/manufacturing/assets                { name, type?, parentId?, teamId? }   a new asset
//   PATCH  /api/orgs/:org/manufacturing/assets/:id            { name?, type?, parentId? }
//   DELETE /api/orgs/:org/manufacturing/assets/:id
//   PUT    /api/orgs/:org/manufacturing/assets/:id/devices    { deviceIds }  devices mounted on it
//
// Blocks are registry assets (public.assets), the same rows the Devices app's Assets table edits --
// under the same rule (src/access/team-rights.ts): an asset is edited by owners/admins, its team's
// leads and teams managing the app for that team. A line's blocks are its team's assets.
import { placeFailure, registerEquipment } from "../places/register";
import { Elysia, t } from "elysia";
import { and, asc, eq, inArray, isNull, or } from "drizzle-orm";
import { db } from "../db/client";
import { projects } from "../db/projects/schema";
import { assets, devices, sensors } from "../db/schema";
import { lines, lineSteps } from "../db/manufacturing/schema";
import { isDenied, resolveAccess } from "../access/guard";
import { appView, isDeniedView, itemRights, mayOwn, ownerChoices, ownerFor, type AppView } from "../access/app-view";
import { canEditTeamRow } from "../access/team-rights";
import { latestValues } from "../energy/overview";

type Set = { status?: number | string };

async function access(request: Request, set: Set, orgSlug: string, teamSlug?: string) {
  const a = await resolveAccess(request, ["manufacturing"], { orgParam: "org" }, { org: orgSlug });
  if (isDenied(a)) {
    set.status = a.status;
    return { error: a.error } as const;
  }
  const v = await appView(a, "manufacturing", teamSlug);
  if (isDeniedView(v)) {
    set.status = v.status;
    return { error: v.error } as const;
  }
  return v;
}
type Ctx = AppView;

const FORBIDDEN = { error: "only org owners/admins, the line team's leads and teams that manage it can edit it" };
const forbid = (set: Set) => ((set.status = 403), FORBIDDEN);

// May edit assets owned by `teamId` (null = the org's): the D35 rule plus manager grants.
const editsTeam = (c: Ctx, teamId: string | null) => canEditTeamRow(c.rights, teamId) || (!!teamId && ownerChoices(c).teams.has(teamId));

async function lineOf(c: Ctx, id: string) {
  const [l] = await db.select().from(lines).where(and(eq(lines.id, id), eq(lines.organizationId, c.orgId)));
  return l && c.allowsItem(l) ? { ...l, ...itemRights(c, l) } : undefined;
}

const slugify = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48) || "asset";

// Assets a line's blocks may be: its team's (org lines: org assets), and anything already on it;
// org owners/admins may place any of the org's assets.
async function placeable(c: Ctx, line: { id: string; teamId: string | null }, ids: string[]) {
  if (!ids.length) return [];
  const rows = await db.select({ id: assets.id, team: assets.team_id }).from(assets).where(and(eq(assets.organization_id, c.orgId), inArray(assets.id, ids)));
  const already = new Set((await db.select({ id: lineSteps.assetId }).from(lineSteps).where(eq(lineSteps.lineId, line.id))).map((r) => r.id));
  return rows.filter((r) => c.orgAdmin || already.has(r.id) || r.team === line.teamId).map((r) => r.id);
}

async function editableAsset(c: Ctx, id: string) {
  const [row] = await db.select().from(assets).where(and(eq(assets.id, id), eq(assets.organization_id, c.orgId)));
  return row && editsTeam(c, row.team_id) ? row : undefined;
}

async function snapshot(c: Ctx) {
  const lineRows = (await db.select().from(lines).where(eq(lines.organizationId, c.orgId)).orderBy(asc(lines.sort), asc(lines.createdAt))).filter((l) => c.allowsItem(l));
  const stepRows = lineRows.length
    ? await db.select().from(lineSteps).where(inArray(lineSteps.lineId, lineRows.map((l) => l.id))).orderBy(asc(lineSteps.position))
    : [];
  // Teams whose assets make up this view's palette: the teams of its lines the caller may edit,
  // plus (main view) every team the caller may create for.
  const choices = ownerChoices(c);
  const teams = new Set<string>([...lineRows.map((l) => l.teamId).filter((x): x is string => !!x && editsTeam(c, x)), ...(c.team ? [] : choices.teams)]);
  if (c.team && editsTeam(c, c.team.id)) teams.add(c.team.id);
  const placed = [...new Set(stepRows.map((s) => s.assetId))];
  const conds = [...(teams.size ? [inArray(assets.team_id, [...teams])] : []), ...(placed.length ? [inArray(assets.id, placed)] : [])];
  const assetRows = conds.length ? await db.select().from(assets).where(and(eq(assets.organization_id, c.orgId), or(...conds))).orderBy(asc(assets.asset_name)) : [];
  // Devices mounted on those assets, plus the palette teams' own devices -- those the caller sees.
  const assetIds = assetRows.map((a) => a.id);
  const dconds = [...(teams.size ? [inArray(devices.team_id, [...teams])] : []), ...(assetIds.length ? [inArray(devices.asset_id, assetIds)] : [])];
  const deviceRows = (dconds.length ? await db.select().from(devices).where(and(eq(devices.organization_id, c.orgId), or(...dconds))) : []).filter((d) => c.sees(d));
  const sensorRows = deviceRows.length
    ? await db.select({ deviceId: sensors.device_id, type: sensors.sensor_type }).from(sensors).where(and(inArray(sensors.device_id, deviceRows.map((d) => d.id)), eq(sensors.allow, true)))
    : [];
  const slugs = new Map((await db.select({ id: projects.id, slug: projects.slug }).from(projects).where(eq(projects.organizationId, c.orgId))).map((p) => [p.id, p.slug]));
  return {
    team: c.team,
    canCreate: choices.org || choices.teams.size > 0,
    canManage: choices.org || choices.teams.size > 0 || lineRows.some((l) => itemRights(c, l).manage),
    owners: { org: choices.org, teams: [...choices.teams].map((id) => ({ id, slug: slugs.get(id) ?? id })) },
    lines: lineRows.map((l) => ({
      id: l.id,
      name: l.name,
      description: l.description,
      team: l.teamId ? (slugs.get(l.teamId) ?? null) : null,
      teamId: l.teamId,
      canManage: itemRights(c, l).manage,
      steps: stepRows.filter((s) => s.lineId === l.id).map((s) => s.assetId),
    })),
    // teamOwned = the caller may edit it (its palette); teamId = the team that owns it.
    assets: assetRows.map((a) => ({
      id: a.id,
      name: a.asset_name,
      slug: a.asset_slug,
      type: a.asset_type,
      parentId: a.parent_asset_id,
      teamId: a.team_id,
      teamOwned: editsTeam(c, a.team_id),
    })),
    devices: deviceRows.map((d) => ({
      id: d.id,
      model: d.device_model,
      label: d.serial_number ?? d.dev_eui ?? d.mac_address ?? d.id.slice(0, 8),
      assetId: d.asset_id,
      teamId: d.team_id,
      teamOwned: !!d.team_id && editsTeam(c, d.team_id),
      allow: d.allow,
      sensorTypes: [...new Set(sensorRows.filter((s) => s.deviceId === d.id).map((s) => s.type))].sort(),
    })),
  };
}

// A block's state from its devices' latest readings: fault (an error/alarm code is set), running
// (drawing power or an input/output is on), idle (online, neither), offline (nothing for 15 min).
const ONLINE_MS = 15 * 60_000;
const FAULT_TYPES = ["error_code", "alarm_status", "alarm_type", "tamper_status"];
const RUN_TYPES = ["c1_state", "c2_state", "digital_input", "motion_status", "solenoid_valve_status", "pulse_state"];
function deviceState(values: Map<string, { v: number; t: number }> | undefined, now: number) {
  if (!values?.size) return "offline" as const;
  const last = Math.max(...[...values.values()].map((x) => x.t));
  if (now - last > ONLINE_MS) return "offline" as const;
  if (FAULT_TYPES.some((k) => (values.get(k)?.v ?? 0) !== 0)) return "fault" as const;
  if ((values.get("power_p_total")?.v ?? 0) > 50 || RUN_TYPES.some((k) => (values.get(k)?.v ?? 0) > 0)) return "running" as const;
  return "idle" as const;
}

const orgParams = t.Object({ org: t.String() });
const idParams = t.Object({ org: t.String(), id: t.String({ format: "uuid" }) });
const teamQ = t.Object({ team: t.Optional(t.String({ maxLength: 80 })) });
const owner = t.Optional(t.Union([t.String({ format: "uuid" }), t.Null()]));
const assetBody = t.Object({
  name: t.String({ minLength: 1, maxLength: 120 }),
  type: t.Optional(t.Union([t.String({ maxLength: 60 }), t.Null()])),
  parentId: t.Optional(t.Union([t.String({ format: "uuid" }), t.Null()])),
  teamId: owner,
});

export const manufacturingRoutes = new Elysia()
  .get(
    "/api/orgs/:org/manufacturing",
    async ({ request, set, params, query }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      return snapshot(c);
    },
    { params: orgParams, query: teamQ, detail: { summary: "Production lines, blocks and devices (the caller's view)", tags: ["manufacturing"] } },
  )
  .get(
    "/api/orgs/:org/manufacturing/live",
    async ({ request, set, params, query }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const snap = await snapshot(c);
      const types = [...new Set(snap.devices.flatMap((d) => d.sensorTypes))];
      const now = new Date();
      const latest = await latestValues(c.orgSlug, snap.devices.map((d) => d.id), types, now);
      return Object.fromEntries(
        snap.devices.map((d) => {
          const values = latest.get(d.id);
          return [
            d.id,
            {
              state: deviceState(values, now.getTime()),
              lastSeen: values?.size ? Math.max(...[...values.values()].map((x) => x.t)) : null,
              values: Object.fromEntries([...(values ?? new Map()).entries()].map(([k, x]) => [k, x.v])),
            },
          ];
        }),
      );
    },
    { params: orgParams, query: teamQ, detail: { summary: "Latest readings of the view's devices and each one's state", tags: ["manufacturing"] } },
  )
  .post(
    "/api/orgs/:org/manufacturing/lines",
    async ({ request, set, params, query, body }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const teamId = ownerFor(c, body.teamId);
      if (!mayOwn(c, teamId)) return forbid(set);
      const n = (await db.select({ id: lines.id }).from(lines).where(eq(lines.organizationId, c.orgId))).length;
      const [row] = await db.insert(lines).values({ organizationId: c.orgId, teamId, name: body.name, description: body.description ?? null, sort: n }).returning();
      set.status = 201;
      return row;
    },
    {
      params: orgParams,
      query: teamQ,
      body: t.Object({ name: t.String({ minLength: 1, maxLength: 120 }), description: t.Optional(t.Union([t.String({ maxLength: 500 }), t.Null()])), teamId: owner }),
      detail: { summary: "Create a production line", tags: ["manufacturing"] },
    },
  )
  .put(
    "/api/orgs/:org/manufacturing/lines/order",
    async ({ request, set, params, query, body }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      // Reorders only lines the caller manages; the others keep their place numbers.
      const mine = new Set((await db.select().from(lines).where(and(eq(lines.organizationId, c.orgId), inArray(lines.id, body.ids.length ? body.ids : ["00000000-0000-0000-0000-000000000000"])))).filter((l) => c.allowsItem(l) && itemRights(c, l).manage).map((l) => l.id));
      if (!mine.size) return forbid(set);
      await db.transaction(async (tx) => {
        for (const [i, id] of body.ids.entries()) if (mine.has(id)) await tx.update(lines).set({ sort: i }).where(eq(lines.id, id));
      });
      return { ok: true };
    },
    { params: orgParams, query: teamQ, body: t.Object({ ids: t.Array(t.String({ format: "uuid" }), { maxItems: 200 }) }), detail: { summary: "Reorder the lines", tags: ["manufacturing"] } },
  )
  .patch(
    "/api/orgs/:org/manufacturing/lines/:id",
    async ({ request, set, params, query, body }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const l = await lineOf(c, params.id);
      if (!l) return ((set.status = 404), { error: "line not found" });
      if (!l.manage) return forbid(set);
      const [row] = await db.update(lines).set(body).where(eq(lines.id, l.id)).returning();
      return row;
    },
    { params: idParams, query: teamQ, body: t.Object({ name: t.Optional(t.String({ minLength: 1, maxLength: 120 })), description: t.Optional(t.Union([t.String({ maxLength: 500 }), t.Null()])) }), detail: { summary: "Rename a line", tags: ["manufacturing"] } },
  )
  .delete(
    "/api/orgs/:org/manufacturing/lines/:id",
    async ({ request, set, params, query }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const l = await lineOf(c, params.id);
      if (!l) return ((set.status = 404), { error: "line not found" });
      if (!l.manage) return forbid(set);
      await db.delete(lines).where(eq(lines.id, l.id));
      return { ok: true };
    },
    { params: idParams, query: teamQ, detail: { summary: "Delete a line (its assets stay)", tags: ["manufacturing"] } },
  )
  .put(
    "/api/orgs/:org/manufacturing/lines/:id/steps",
    async ({ request, set, params, query, body }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const l = await lineOf(c, params.id);
      if (!l) return ((set.status = 404), { error: "line not found" });
      if (!l.manage) return forbid(set);
      const ids = [...new Set(body.assetIds)];
      const ok = new Set(await placeable(c, l, ids));
      const bad = ids.filter((id) => !ok.has(id));
      if (bad.length) {
        set.status = 400;
        return { error: "a line's blocks are its team's assets", assets: bad };
      }
      await db.transaction(async (tx) => {
        await tx.delete(lineSteps).where(eq(lineSteps.lineId, l.id));
        if (ids.length) await tx.insert(lineSteps).values(ids.map((assetId, position) => ({ organizationId: c.orgId, lineId: l.id, assetId, position })));
      });
      return { ok: true, steps: ids };
    },
    { params: idParams, query: teamQ, body: t.Object({ assetIds: t.Array(t.String({ format: "uuid" }), { maxItems: 100 }) }), detail: { summary: "Set a line's blocks in order", tags: ["manufacturing"] } },
  )
  .post(
    "/api/orgs/:org/manufacturing/assets",
    async ({ request, set, params, query, body }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const teamId = ownerFor(c, body.teamId);
      if (!editsTeam(c, teamId) && !mayOwn(c, teamId)) return forbid(set);
      if (body.parentId && !(await editableAsset(c, body.parentId))) {
        set.status = 400;
        return { error: "the parent must be an asset you can edit" };
      }
      // D93: equipment through the one way in (its Inventory item and placement history come with it)
      try {
        const row = await db.transaction((tx) => registerEquipment(tx, { orgId: c.orgId, teamId, name: body.name, type: body.type ?? null, parentId: body.parentId ?? null, via: "manufacturing", createdBy: c.userId ?? null }));
        set.status = 201;
        return row;
      } catch (e) {
        const f = placeFailure(e);
        if (!f) throw e;
        set.status = f.status;
        return { error: f.error };
      }
    },
    { params: orgParams, query: teamQ, body: assetBody, detail: { summary: "Create an asset (a block)", tags: ["manufacturing"] } },
  )
  .patch(
    "/api/orgs/:org/manufacturing/assets/:id",
    async ({ request, set, params, query, body }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      if (!(await editableAsset(c, params.id))) return ((set.status = 404), { error: "asset not found (or not yours to edit)" });
      if (body.parentId === params.id) return ((set.status = 400), { error: "an asset can't be its own parent" });
      const patch: Partial<typeof assets.$inferInsert> = { updated_at: new Date() };
      if (body.name !== undefined) patch.asset_name = body.name;
      if (body.type !== undefined) patch.asset_type = body.type;
      if (body.parentId !== undefined) patch.parent_asset_id = body.parentId;
      const [row] = await db.update(assets).set(patch).where(eq(assets.id, params.id)).returning();
      return row;
    },
    { params: idParams, query: teamQ, body: t.Partial(t.Omit(assetBody, ["teamId"])), detail: { summary: "Edit an asset", tags: ["manufacturing"] } },
  )
  .delete(
    "/api/orgs/:org/manufacturing/assets/:id",
    async ({ request, set, params, query }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      if (!(await editableAsset(c, params.id))) return ((set.status = 404), { error: "asset not found (or not yours to edit)" });
      try {
        // Unmount its devices first (they stay registered), then drop it -- line steps cascade.
        await db.transaction(async (tx) => {
          await tx.update(devices).set({ asset_id: null, updated_at: new Date() }).where(eq(devices.asset_id, params.id));
          await tx.delete(assets).where(eq(assets.id, params.id));
        });
      } catch {
        set.status = 409;
        return { error: "this asset still has child assets or sensors pointing at it" };
      }
      return { ok: true };
    },
    { params: idParams, query: teamQ, detail: { summary: "Delete an asset", tags: ["manufacturing"] } },
  )
  .put(
    "/api/orgs/:org/manufacturing/assets/:id/devices",
    async ({ request, set, params, query, body }) => {
      const c = await access(request, set, params.org, query.team);
      if ("error" in c) return c;
      const asset = await editableAsset(c, params.id);
      if (!asset) return ((set.status = 404), { error: "asset not found (or not yours to edit)" });
      const ids = [...new Set(body.deviceIds)];
      // The asset's team's devices (an org asset: the org's devices) the caller sees; owners/admins any.
      const rows = ids.length ? await db.select().from(devices).where(and(eq(devices.organization_id, c.orgId), inArray(devices.id, ids))) : [];
      const okDevice = (d: (typeof rows)[number]) => c.sees(d) && (c.orgAdmin || d.team_id === asset.team_id);
      if (rows.length !== ids.length || !rows.every(okDevice)) {
        set.status = 400;
        return { error: "only the asset team's own devices can be mounted on it" };
      }
      await db.transaction(async (tx) => {
        // Unmount this team's devices not in the list (others' devices an admin mounted stay).
        await tx
          .update(devices)
          .set({ asset_id: null, updated_at: new Date() })
          .where(and(eq(devices.asset_id, params.id), asset.team_id ? eq(devices.team_id, asset.team_id) : isNull(devices.team_id)));
        if (ids.length) await tx.update(devices).set({ asset_id: params.id, updated_at: new Date() }).where(inArray(devices.id, ids));
      });
      return { ok: true };
    },
    { params: idParams, query: teamQ, body: t.Object({ deviceIds: t.Array(t.String({ format: "uuid" }), { maxItems: 50 }) }), detail: { summary: "Set the devices mounted on an asset", tags: ["manufacturing"] } },
  );
