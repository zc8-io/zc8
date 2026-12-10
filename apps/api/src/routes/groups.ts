// Groups of devices, assets or sensors (DECISIONS.md D58; device groups were D6 part 2). Every group is
// owned by a team and is a tag the rest of zc8 can target: commands to every device in it now (this
// file) or on a schedule (device-commands.ts), the sensor map's filter, and -- next -- alerts, reports
// and common configuration.
//
//   GET    /api/orgs/:org/groups                       groups the caller may see + members + rights
//   PUT    /api/orgs/:org/groups/settings              { managers: "admins" | "leads" }   owners/admins
//   POST   /api/orgs/:org/groups                       { kind, teamId, name, description?, visibility? }
//   PATCH  /api/orgs/:org/groups/:id                   { name?, description?, visibility? }
//   DELETE /api/orgs/:org/groups/:id
//   PUT    /api/orgs/:org/groups/:id/members/:memberId (a device, asset or sensor id, by the group's kind)
//   DELETE /api/orgs/:org/groups/:id/members/:memberId
//   GET    /api/orgs/:org/groups/:id/commands          commands its devices support (with how many do)
//   POST   /api/orgs/:org/groups/:id/commands          { action }  -> one job per device (the D33 engine)
//   GET    /api/orgs/:org/groups/:id/configs           per model: devices, and which hold a desired config
//   POST   /api/orgs/:org/groups/:id/configs/copy      { from, kind, apply } -> that device's desired
//                                                      settings/measurements to every same-model device
//
// Who: reading -- anyone who may use the Devices or Maps app (team-visibility groups: that team's
// members and owners/admins). Managing -- owners/admins; plus, when an owner/admin turns it on
// (org_apps devices config `groupManagers: "leads"`), each team's leads for their own team's groups.
// Commands keep the D33 rule per device: owners/admins, or leads of the device's team.
import { Elysia, t } from "elysia";
import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "../db/client";
import { GROUP_KINDS, assetGroupAssets, deviceGroupDevices, deviceGroups, sensorGroupSensors, VISIBILITIES } from "../db/schema";
import { orgApps, projects } from "../db/projects/schema";
import { isDenied, resolveAccess } from "../access/guard";
import { teamRights, type TeamRights } from "../access/team-rights";
import { checkLimit } from "../billing/limits";
import { slugify } from "../lib/slug";
import { oneOf } from "../lib/one-of";
import { availableCommands, runAction, CommandError } from "../lns/engine";
import { groupDevices } from "../data/groups";
import { deviceConfigs } from "../db/lns/schema";
import { codecFor } from "../lns/codecs";

type Set = { status?: number | string };
const fail = (set: Set, status: number, error: string) => {
  set.status = status;
  return { error } as const;
};
const pgCode = (err: unknown): string | undefined => (err as { code?: string })?.code ?? (err as { cause?: { code?: string } })?.cause?.code;

type Ctx = { orgId: string; userId: string; rights: TeamRights; leadsManage: boolean };

async function ctxOf(request: Request, set: Set, org: string): Promise<Ctx | { error: string }> {
  const a = await resolveAccess(request, ["devices", "maps"], { orgParam: "org" }, { org });
  if (isDenied(a)) return fail(set, a.status, a.error);
  if (a.kind !== "user") return fail(set, 400, "per user/org");
  const rights = await teamRights(a);
  const [cfg] = await db.select({ config: orgApps.config }).from(orgApps).where(and(eq(orgApps.organizationId, a.orgId), eq(orgApps.appSlug, "devices")));
  return { orgId: a.orgId, userId: a.userId, rights, leadsManage: cfg?.config?.groupManagers === "leads" };
}

const canManage = (c: Ctx, teamId: string) => c.rights.orgAdmin || (c.leadsManage && c.rights.lead.has(teamId));
const canSee = (c: Ctx, g: { team_id: string; visibility: string }) => c.rights.orgAdmin || g.visibility !== "team" || c.rights.member.has(g.team_id);

async function groupFor(c: Ctx, set: Set, id: string, manage: boolean) {
  const [g] = await db.select().from(deviceGroups).where(and(eq(deviceGroups.id, id), eq(deviceGroups.organization_id, c.orgId)));
  if (!g || !canSee(c, g)) return fail(set, 404, "group not found");
  if (manage && !canManage(c, g.team_id)) return fail(set, 403, "only org owners/admins (or this team's leads, if allowed) manage this group");
  return g;
}

export const groupTargetDevices = groupDevices;

const canSendTo = (c: Ctx, d: { team_id: string | null }) => c.rights.orgAdmin || (!!d.team_id && c.rights.lead.has(d.team_id));

const ACTION = t.Union([
  t.Object({ kind: t.Literal("command"), command: t.String({ minLength: 1, maxLength: 60 }), params: t.Optional(t.Record(t.String(), t.Unknown())) }),
  t.Object({ kind: t.Literal("rotation") }),
  t.Object({ kind: t.Literal("settings") }),
]);
const idP = t.Object({ org: t.String(), id: t.String({ format: "uuid" }) });

export const groupRoutes = new Elysia()
  .get(
    "/api/orgs/:org/groups",
    async ({ request, set, params }) => {
      const c = await ctxOf(request, set, params.org);
      if ("error" in c) return c;
      const all = await db.select().from(deviceGroups).where(eq(deviceGroups.organization_id, c.orgId)).orderBy(deviceGroups.kind, deviceGroups.name);
      const groups = all.filter((g) => canSee(c, g));
      const ids = groups.map((g) => g.id);
      const [dm, am, sm, teamRows] = ids.length
        ? await Promise.all([
            db.select({ g: deviceGroupDevices.device_group_id, m: deviceGroupDevices.device_id }).from(deviceGroupDevices).where(inArray(deviceGroupDevices.device_group_id, ids)),
            db.select({ g: assetGroupAssets.group_id, m: assetGroupAssets.asset_id }).from(assetGroupAssets).where(inArray(assetGroupAssets.group_id, ids)),
            db.select({ g: sensorGroupSensors.group_id, m: sensorGroupSensors.sensor_id }).from(sensorGroupSensors).where(inArray(sensorGroupSensors.group_id, ids)),
            db.select({ id: projects.id, name: projects.displayName, slug: projects.slug }).from(projects).where(eq(projects.organizationId, c.orgId)),
          ])
        : [[], [], [], await db.select({ id: projects.id, name: projects.displayName, slug: projects.slug }).from(projects).where(eq(projects.organizationId, c.orgId))];
      // display_name is a locale map ({pt, en}); the page prints a string.
      const teams = teamRows.map((tm) => ({ id: tm.id, slug: tm.slug, name: tm.name?.pt ?? tm.name?.en ?? tm.slug }));
      const members = new Map<string, string[]>();
      for (const r of [...dm, ...am, ...sm]) members.set(r.g, [...(members.get(r.g) ?? []), r.m]);
      return {
        settings: { managers: c.leadsManage ? "leads" : "admins" },
        canAdmin: c.rights.orgAdmin,
        // Teams the caller may create groups for.
        manageTeams: teams.filter((tm) => canManage(c, tm.id)).map((tm) => tm.id),
        teams,
        groups: groups.map((g) => ({ id: g.id, kind: g.kind, name: g.name, description: g.description, teamId: g.team_id, visibility: g.visibility, members: members.get(g.id) ?? [], canManage: canManage(c, g.team_id) })),
      };
    },
    { params: t.Object({ org: t.String() }), detail: { summary: "Groups of devices, assets and sensors", tags: ["groups"] } },
  )
  .put(
    "/api/orgs/:org/groups/settings",
    async ({ request, set, params, body }) => {
      const c = await ctxOf(request, set, params.org);
      if ("error" in c) return c;
      if (!c.rights.orgAdmin) return fail(set, 403, "org owners/admins only");
      const res = await db
        .update(orgApps)
        .set({ config: sql`${orgApps.config} || ${JSON.stringify({ groupManagers: body.managers })}::jsonb` })
        .where(and(eq(orgApps.organizationId, c.orgId), eq(orgApps.appSlug, "devices")))
        .returning({ app: orgApps.appSlug });
      if (!res.length) return fail(set, 409, "the Devices app isn't installed in this organization");
      return { ok: true };
    },
    { params: t.Object({ org: t.String() }), body: t.Object({ managers: oneOf(["admins", "leads"] as const) }), detail: { summary: "Who manages groups", tags: ["groups"] } },
  )
  .post(
    "/api/orgs/:org/groups",
    async ({ request, set, params, body }) => {
      const c = await ctxOf(request, set, params.org);
      if ("error" in c) return c;
      if (!canManage(c, body.teamId)) return fail(set, 403, "you can't create groups for this team");
      const overLimit = await checkLimit(c.orgId, "deviceGroups");
      if (overLimit) return fail(set, 402, overLimit);
      try {
        const [row] = await db
          .insert(deviceGroups)
          .values({ organization_id: c.orgId, team_id: body.teamId, kind: body.kind, slug: slugify(body.name), name: body.name, description: body.description ?? null, visibility: body.visibility ?? "team", created_by: c.userId })
          .returning();
        set.status = 201;
        return row;
      } catch (err) {
        if (pgCode(err) === "23505") return fail(set, 409, "this team already has a group with that name");
        if (pgCode(err) === "23503") return fail(set, 400, "team is not part of this organization");
        throw err;
      }
    },
    {
      params: t.Object({ org: t.String() }),
      body: t.Object({ kind: oneOf(GROUP_KINDS), teamId: t.String({ format: "uuid" }), name: t.String({ minLength: 1, maxLength: 120 }), description: t.Optional(t.String({ maxLength: 500 })), visibility: t.Optional(oneOf(VISIBILITIES)) }),
      detail: { summary: "Create a group", tags: ["groups"] },
    },
  )
  .patch(
    "/api/orgs/:org/groups/:id",
    async ({ request, set, params, body }) => {
      const c = await ctxOf(request, set, params.org);
      if ("error" in c) return c;
      const g = await groupFor(c, set, params.id, true);
      if ("error" in g) return g;
      await db.update(deviceGroups).set({ ...body, updated_at: new Date() }).where(eq(deviceGroups.id, g.id));
      return { ok: true };
    },
    { params: idP, body: t.Object({ name: t.Optional(t.String({ minLength: 1, maxLength: 120 })), description: t.Optional(t.Nullable(t.String({ maxLength: 500 }))), visibility: t.Optional(oneOf(VISIBILITIES)) }), detail: { summary: "Update a group", tags: ["groups"] } },
  )
  .delete(
    "/api/orgs/:org/groups/:id",
    async ({ request, set, params }) => {
      const c = await ctxOf(request, set, params.org);
      if ("error" in c) return c;
      const g = await groupFor(c, set, params.id, true);
      if ("error" in g) return g;
      await db.delete(deviceGroups).where(eq(deviceGroups.id, g.id));
      return { ok: true };
    },
    { params: idP, detail: { summary: "Delete a group", tags: ["groups"] } },
  )
  .put(
    "/api/orgs/:org/groups/:id/members/:memberId",
    async ({ request, set, params }) => {
      const c = await ctxOf(request, set, params.org);
      if ("error" in c) return c;
      const g = await groupFor(c, set, params.id, true);
      if ("error" in g) return g;
      const base = { organization_id: c.orgId, assigned_by: c.userId };
      try {
        if (g.kind === "device") await db.insert(deviceGroupDevices).values({ ...base, device_group_id: g.id, device_id: params.memberId }).onConflictDoNothing();
        else if (g.kind === "asset") await db.insert(assetGroupAssets).values({ ...base, group_id: g.id, asset_id: params.memberId }).onConflictDoNothing();
        else await db.insert(sensorGroupSensors).values({ ...base, group_id: g.id, sensor_id: params.memberId }).onConflictDoNothing();
        return { ok: true };
      } catch (err) {
        if (pgCode(err) === "23503") return fail(set, 400, `that ${g.kind} is not part of this organization`);
        throw err;
      }
    },
    { params: t.Object({ org: t.String(), id: t.String({ format: "uuid" }), memberId: t.String({ format: "uuid" }) }), detail: { summary: "Add a member to a group", tags: ["groups"] } },
  )
  .delete(
    "/api/orgs/:org/groups/:id/members/:memberId",
    async ({ request, set, params }) => {
      const c = await ctxOf(request, set, params.org);
      if ("error" in c) return c;
      const g = await groupFor(c, set, params.id, true);
      if ("error" in g) return g;
      if (g.kind === "device") await db.delete(deviceGroupDevices).where(and(eq(deviceGroupDevices.device_group_id, g.id), eq(deviceGroupDevices.device_id, params.memberId)));
      else if (g.kind === "asset") await db.delete(assetGroupAssets).where(and(eq(assetGroupAssets.group_id, g.id), eq(assetGroupAssets.asset_id, params.memberId)));
      else await db.delete(sensorGroupSensors).where(and(eq(sensorGroupSensors.group_id, g.id), eq(sensorGroupSensors.sensor_id, params.memberId)));
      return { ok: true };
    },
    { params: t.Object({ org: t.String(), id: t.String({ format: "uuid" }), memberId: t.String({ format: "uuid" }) }), detail: { summary: "Remove a member from a group", tags: ["groups"] } },
  )
  .get(
    "/api/orgs/:org/groups/:id/commands",
    async ({ request, set, params }) => {
      const c = await ctxOf(request, set, params.org);
      if ("error" in c) return c;
      const g = await groupFor(c, set, params.id, false);
      if ("error" in g) return g;
      const targets = await groupTargetDevices(c.orgId, g);
      const byModel = new Map<string, number>();
      for (const d of targets) byModel.set(d.device_model, (byModel.get(d.device_model) ?? 0) + 1);
      const commands = new Map<string, { name: string; label: string; devices: number; params: unknown[] }>();
      for (const [model, n] of byModel)
        for (const cmd of await availableCommands(model)) {
          const cur = commands.get(cmd.name);
          commands.set(cmd.name, { name: cmd.name, label: cmd.label, params: cmd.params ?? [], devices: (cur?.devices ?? 0) + n });
        }
      return { devices: targets.length, sendable: targets.filter((d) => canSendTo(c, d)).length, commands: [...commands.values()].sort((a, b) => b.devices - a.devices || a.label.localeCompare(b.label)) };
    },
    { params: idP, detail: { summary: "Commands a group's devices support", tags: ["groups"] } },
  )
  .post(
    "/api/orgs/:org/groups/:id/commands",
    async ({ request, set, params, body }) => {
      const c = await ctxOf(request, set, params.org);
      if ("error" in c) return c;
      const g = await groupFor(c, set, params.id, false);
      if ("error" in g) return g;
      const targets = await groupTargetDevices(c.orgId, g);
      if (!targets.length) return fail(set, 400, "this group reaches no device");
      const results: { deviceId: string; ok: boolean; error?: string }[] = [];
      for (const d of targets) {
        if (!canSendTo(c, d)) {
          results.push({ deviceId: d.id, ok: false, error: "not allowed" });
          continue;
        }
        if (body.action.kind === "command" && !(await availableCommands(d.device_model)).some((x) => x.name === (body.action as { command: string }).command)) {
          results.push({ deviceId: d.id, ok: false, error: `not supported by ${d.device_model}` });
          continue;
        }
        try {
          await runAction(d, body.action, { userId: c.userId, source: "manual" });
          results.push({ deviceId: d.id, ok: true });
        } catch (err) {
          results.push({ deviceId: d.id, ok: false, error: err instanceof CommandError ? err.message : (err as Error).message });
        }
      }
      return { sent: results.filter((r) => r.ok).length, results };
    },
    { params: idP, body: t.Object({ action: ACTION }), detail: { summary: "Send a command to every device of a group", tags: ["groups"] } },
  )
  .get(
    "/api/orgs/:org/groups/:id/configs",
    async ({ request, set, params }) => {
      const c = await ctxOf(request, set, params.org);
      if ("error" in c) return c;
      const g = await groupFor(c, set, params.id, false);
      if ("error" in g) return g;
      const targets = await groupDevices(c.orgId, g);
      const cfgs = targets.length ? await db.select().from(deviceConfigs).where(inArray(deviceConfigs.registryDeviceId, targets.map((d) => d.id))) : [];
      const models = new Map<string, { model: string; settings: boolean; measurements: boolean; devices: { id: string; label: string; settings: { desired: number; applied: number } | null; measurements: { desired: number; applied: number } | null }[] }>();
      for (const d of targets) {
        const codec = codecFor(d.device_model);
        const m = models.get(d.device_model) ?? { model: d.device_model, settings: !!codec?.settings, measurements: !!codec?.measurementIds, devices: [] };
        const of = (kind: string) => {
          const r = cfgs.find((x) => x.registryDeviceId === d.id && x.kind === kind);
          return r ? { desired: r.desiredVersion, applied: r.appliedVersion ?? 0 } : null;
        };
        m.devices.push({ id: d.id, label: `${d.device_model.toUpperCase()} · ${d.serial_number ?? d.dev_eui ?? d.id.slice(-8)}`, settings: of("settings"), measurements: of("measurements") });
        models.set(d.device_model, m);
      }
      // Only models that have something to configure.
      return { models: [...models.values()].filter((m) => m.settings || m.measurements) };
    },
    { params: idP, detail: { summary: "A group's configurable devices, per model", tags: ["groups"] } },
  )
  .post(
    "/api/orgs/:org/groups/:id/configs/copy",
    async ({ request, set, params, body }) => {
      const c = await ctxOf(request, set, params.org);
      if ("error" in c) return c;
      const g = await groupFor(c, set, params.id, false);
      if ("error" in g) return g;
      const targets = await groupDevices(c.orgId, g);
      const source = targets.find((d) => d.id === body.from);
      if (!source) return fail(set, 400, "the source device isn't in this group");
      const [cfg] = await db.select().from(deviceConfigs).where(and(eq(deviceConfigs.registryDeviceId, source.id), eq(deviceConfigs.kind, body.kind)));
      if (!cfg) return fail(set, 400, `that device has no desired ${body.kind} yet: set them in its own panel first`);
      const codec = codecFor(source.device_model);
      if (body.kind === "settings" && codec?.settings) {
        const err = codec.settings.validate(cfg.desired as Record<string, unknown>);
        if (err) return fail(set, 400, err);
      }
      const results: { deviceId: string; ok: boolean; error?: string }[] = [];
      for (const d of targets) {
        if (d.device_model !== source.device_model) continue; // a configuration is per model
        if (!canSendTo(c, d)) {
          results.push({ deviceId: d.id, ok: false, error: "not allowed" });
          continue;
        }
        try {
          if (d.id !== source.id) {
            const [prev] = await db.select().from(deviceConfigs).where(and(eq(deviceConfigs.registryDeviceId, d.id), eq(deviceConfigs.kind, body.kind)));
            const values = { desired: cfg.desired, desiredVersion: (prev?.desiredVersion ?? 0) + 1, updatedBy: c.userId, updatedAt: new Date() };
            if (prev) await db.update(deviceConfigs).set(values).where(eq(deviceConfigs.id, prev.id));
            else await db.insert(deviceConfigs).values({ organizationId: c.orgId, registryDeviceId: d.id, kind: body.kind, ...values });
          }
          if (body.apply) await runAction(d, { kind: body.kind === "settings" ? "settings" : "rotation" }, { userId: c.userId, source: "manual" });
          results.push({ deviceId: d.id, ok: true });
        } catch (err) {
          results.push({ deviceId: d.id, ok: false, error: (err as Error).message });
        }
      }
      return { model: source.device_model, updated: results.filter((r) => r.ok).length, results };
    },
    {
      params: idP,
      body: t.Object({ from: t.String({ format: "uuid" }), kind: oneOf(["settings", "measurements"] as const), apply: t.Optional(t.Boolean()) }),
      detail: { summary: "Copy one device's desired configuration to the group's devices of its model", tags: ["groups"] },
    },
  );
