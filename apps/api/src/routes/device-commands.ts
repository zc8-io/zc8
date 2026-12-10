// Device commands, jobs, desired settings and schedules (DECISIONS.md D33; engine: src/lns/engine.ts).
// Read: anyone who may use the Devices or Maps app in the org. Send / change: org owners/admins, or
// leads of the team that owns the device.
//   GET    /api/orgs/:org/devices/:id/commands             everything the device panel needs
//   POST   /api/orgs/:org/devices/:id/commands             { command, params? }
//   PUT    /api/orgs/:org/devices/:id/configs/:kind        { desired }  (kind: measurements | settings)
//   POST   /api/orgs/:org/devices/:id/rotation             start/restart the measurement rotation
//   POST   /api/orgs/:org/devices/:id/settings/apply       send the desired settings (only what changed)
//   POST   /api/orgs/:org/command-jobs/:id/cancel
//   GET    /api/orgs/:org/command-schedules?device=        schedules (one device, or all)
//   POST   /api/orgs/:org/command-schedules                { label, cron, action, deviceId | deviceGroupId }
//   PATCH  /api/orgs/:org/command-schedules/:id            { label?, cron?, action?, enabled? }
//   DELETE /api/orgs/:org/command-schedules/:id
// Platform admins:
//   GET    /api/platform/lns/models                         model capabilities
//   PUT    /api/platform/lns/models/:model                  { downlinkFPort, maxPayload, measurementFrame }
import { Elysia, t } from "elysia";
import { and, desc, eq, inArray } from "drizzle-orm";
import { db, ownerDb } from "../db/client";
import { teamMember } from "../db/auth/schema";
import { deviceGroups, devices } from "../db/schema";
import { type ScheduleAction, commandJobs, commandSchedules, deviceConfigs, lnsDownlinks, lnsUplinks, modelCapabilities } from "../db/lns/schema";
import { isDenied, resolveAccess } from "../access/guard";
import { requirePlatformAdmin } from "./platform";
import { CommandError, applySettings, availableCommands, cancelJob, lnsLink, runAction, sendCommand, startRotation } from "../lns/engine";
import { codecFor } from "../lns/codecs";
import { nextRun, parseCron } from "../lns/cron";

type Set = { status?: number | string };
const fail = (set: Set, status: number, error: string) => {
  set.status = status;
  return { error };
};

async function access(request: Request, set: Set, orgSlug: string) {
  const a = await resolveAccess(request, ["devices", "maps"], { orgParam: "org" }, { org: orgSlug });
  if (isDenied(a)) return fail(set, a.status, a.error);
  if (a.kind !== "user") return fail(set, 400, "per user/org");
  return a;
}

async function canSendTo(a: { role: string | null; userId: string }, device: typeof devices.$inferSelect) {
  if (a.role === "owner" || a.role === "admin") return true;
  if (!device.team_id) return false;
  // Team roles are Better Auth data: owner pool, this user + team only.
  const [m] = await ownerDb.select({ role: teamMember.role }).from(teamMember).where(and(eq(teamMember.teamId, device.team_id), eq(teamMember.userId, a.userId)));
  return m?.role === "lead";
}

async function deviceAccess(request: Request, set: Set, orgSlug: string, deviceId: string, write: boolean) {
  const a = await access(request, set, orgSlug);
  if ("error" in a) return a;
  const [device] = await db.select().from(devices).where(and(eq(devices.id, deviceId), eq(devices.organization_id, a.orgId)));
  if (!device) return fail(set, 404, "device not found");
  const canSend = await canSendTo(a as { role: string | null; userId: string }, device);
  if (write && !canSend) return fail(set, 403, "only org owners/admins and the device team's leads can command this device");
  return { a, device, canSend };
}

const engineError = (set: Set, err: unknown) => {
  if (err instanceof CommandError) return fail(set, 400, err.message);
  throw err;
};

const idP = t.Object({ org: t.String(), id: t.String({ format: "uuid" }) });
const ACTION = t.Union([
  t.Object({ kind: t.Literal("command"), command: t.String({ maxLength: 60 }), params: t.Optional(t.Record(t.String(), t.Any())) }),
  t.Object({ kind: t.Literal("rotation") }),
  t.Object({ kind: t.Literal("settings") }),
]);

export const deviceCommandRoutes = new Elysia()
  .get(
    "/api/orgs/:org/devices/:id/commands",
    async ({ request, set, params }) => {
      const ctx = await deviceAccess(request, set, params.org, params.id, false);
      if ("error" in ctx) return ctx;
      const { device } = ctx;
      const [link, cmds, jobs, recent, configs, [cap], schedules] = await Promise.all([
        lnsLink(device),
        availableCommands(device.device_model),
        db.select().from(commandJobs).where(eq(commandJobs.registryDeviceId, device.id)).orderBy(desc(commandJobs.createdAt)).limit(8),
        db.select().from(lnsDownlinks).where(eq(lnsDownlinks.registryDeviceId, device.id)).orderBy(desc(lnsDownlinks.createdAt)).limit(12),
        db.select().from(deviceConfigs).where(eq(deviceConfigs.registryDeviceId, device.id)),
        db.select().from(modelCapabilities).where(eq(modelCapabilities.deviceModel, device.device_model)),
        db.select().from(commandSchedules).where(eq(commandSchedules.registryDeviceId, device.id)),
      ]);
      const codec = codecFor(device.device_model);
      const nats = cmds.some((c) => c.transport === "nats");
      const [lastUp] = link
        ? await db.select({ at: lnsUplinks.receivedAt, sensorTypes: lnsUplinks.sensorTypes, dr: lnsUplinks.dr, fCnt: lnsUplinks.fCnt }).from(lnsUplinks).where(eq(lnsUplinks.lnsDeviceId, link.device.id)).orderBy(desc(lnsUplinks.receivedAt)).limit(1)
        : [];
      return {
        model: device.device_model,
        canSend: ctx.canSend && (!!link || nats),
        reason: link || nats ? null : "this device isn't linked to a LoRaWAN network server device",
        events: !!link?.server.mqttUrl,
        link: link ? { devEui: link.device.devEui, lastSeenAt: link.device.lastSeenAt, batteryLevel: link.device.batteryLevel, rssi: link.device.lastRssi, snr: link.device.lastSnr, dr: link.device.lastDr } : null,
        lastUplink: lastUp ?? null,
        commands: cmds,
        settingsFields: codec?.settings?.fields ?? null,
        measurements: codec?.measurementIds ? { available: Object.keys(codec.measurementIds).sort(), frameConfigured: !!cap?.measurementFrame, maxIds: cap?.measurementFrame?.maxIds ?? null } : null,
        configs: Object.fromEntries(configs.map((c) => [c.kind, { desired: c.desired, desiredVersion: c.desiredVersion, appliedVersion: c.appliedVersion, updatedAt: c.updatedAt }])),
        jobs: jobs.map((j) => ({ id: j.id, kind: j.kind, label: j.label, status: j.status, step: j.step, steps: j.steps.map((s) => s.label), cycles: j.cycles, attempts: j.attempts, error: j.error, source: j.source, createdAt: j.createdAt, updatedAt: j.updatedAt })),
        recent: recent.map((r) => ({ id: r.id, command: r.command, status: r.status, error: r.error, createdAt: r.createdAt, sentAt: r.sentAt, ackedAt: r.ackedAt })),
        schedules: schedules.map((s) => ({ ...s, nextRunAt: s.enabled ? safeNext(s.cron) : null })),
      };
    },
    { params: idP, detail: { summary: "A device's commands, jobs, settings and schedules", tags: ["commands"] } },
  )
  .post(
    "/api/orgs/:org/devices/:id/commands",
    async ({ request, set, params, body }) => {
      const ctx = await deviceAccess(request, set, params.org, params.id, true);
      if ("error" in ctx) return ctx;
      try {
        const r = await sendCommand({ device: ctx.device, userId: ctx.a.userId, source: "manual", name: body.command, params: body.params });
        return r.kind === "nats" ? { transport: "nats", commandId: r.commandId } : { transport: "lorawan", jobId: r.job.id, status: r.job.status, error: r.job.error };
      } catch (err) {
        return engineError(set, err);
      }
    },
    { params: idP, body: t.Object({ command: t.String({ maxLength: 60 }), params: t.Optional(t.Record(t.String(), t.Any())) }), detail: { summary: "Send a command to a device", tags: ["commands"] } },
  )
  .put(
    "/api/orgs/:org/devices/:id/configs/:kind",
    async ({ request, set, params, body }) => {
      const ctx = await deviceAccess(request, set, params.org, params.id, true);
      if ("error" in ctx) return ctx;
      const codec = codecFor(ctx.device.device_model);
      if (params.kind === "settings") {
        if (!codec?.settings) return fail(set, 400, `${ctx.device.device_model} has no settings`);
        const err = codec.settings.validate(body.desired);
        if (err) return fail(set, 400, err);
      } else {
        if (!codec?.measurementIds) return fail(set, 400, `${ctx.device.device_model} has no selectable measurements`);
        const d = body.desired as { pinned?: unknown; rotating?: unknown };
        const list = [...((d.pinned as string[]) ?? []), ...((d.rotating as string[]) ?? [])];
        if (!Array.isArray(d.pinned ?? []) || !Array.isArray(d.rotating ?? []) || list.some((s) => typeof s !== "string" || !(s in codec.measurementIds!)))
          return fail(set, 400, "pinned/rotating must list this model's measurements");
      }
      const [prev] = await db.select().from(deviceConfigs).where(and(eq(deviceConfigs.registryDeviceId, ctx.device.id), eq(deviceConfigs.kind, params.kind)));
      const values = { desired: body.desired, desiredVersion: (prev?.desiredVersion ?? 0) + 1, updatedBy: ctx.a.userId, updatedAt: new Date() };
      const [row] = prev
        ? await db.update(deviceConfigs).set(values).where(eq(deviceConfigs.id, prev.id)).returning()
        : await db.insert(deviceConfigs).values({ organizationId: ctx.a.orgId, registryDeviceId: ctx.device.id, kind: params.kind, ...values }).returning();
      return { desiredVersion: row!.desiredVersion, appliedVersion: row!.appliedVersion };
    },
    {
      params: t.Object({ org: t.String(), id: t.String({ format: "uuid" }), kind: t.Union([t.Literal("measurements"), t.Literal("settings")]) }),
      body: t.Object({ desired: t.Record(t.String(), t.Any()) }),
      detail: { summary: "Save a device's desired measurements or settings", tags: ["commands"] },
    },
  )
  .post(
    "/api/orgs/:org/devices/:id/rotation",
    async ({ request, set, params }) => {
      const ctx = await deviceAccess(request, set, params.org, params.id, true);
      if ("error" in ctx) return ctx;
      try {
        const job = await startRotation({ device: ctx.device, userId: ctx.a.userId, source: "manual" });
        return { jobId: job.id, pages: job.steps.length };
      } catch (err) {
        return engineError(set, err);
      }
    },
    { params: idP, detail: { summary: "Start the measurement rotation", tags: ["commands"] } },
  )
  .post(
    "/api/orgs/:org/devices/:id/settings/apply",
    async ({ request, set, params }) => {
      const ctx = await deviceAccess(request, set, params.org, params.id, true);
      if ("error" in ctx) return ctx;
      try {
        const job = await applySettings({ device: ctx.device, userId: ctx.a.userId, source: "manual" });
        return job ? { jobId: job.id, downlinks: job.steps.length } : { jobId: null, downlinks: 0, upToDate: true };
      } catch (err) {
        return engineError(set, err);
      }
    },
    { params: idP, detail: { summary: "Apply the desired settings", tags: ["commands"] } },
  )
  .post(
    "/api/orgs/:org/command-jobs/:id/cancel",
    async ({ request, set, params }) => {
      const a = await access(request, set, params.org);
      if ("error" in a) return a;
      const [job] = await db.select().from(commandJobs).where(and(eq(commandJobs.id, params.id), eq(commandJobs.organizationId, a.orgId)));
      if (!job) return fail(set, 404, "job not found");
      const [device] = await db.select().from(devices).where(eq(devices.id, job.registryDeviceId));
      if (!device || !(await canSendTo(a as { role: string | null; userId: string }, device))) return fail(set, 403, "not allowed");
      return (await cancelJob(a.orgId, job.id)) ? { ok: true } : fail(set, 409, "job isn't running");
    },
    { params: idP, detail: { summary: "Cancel a command job", tags: ["commands"] } },
  )
  // ---- schedules ----
  .get(
    "/api/orgs/:org/command-schedules",
    async ({ request, set, params, query }) => {
      const a = await access(request, set, params.org);
      if ("error" in a) return a;
      const rows = await db
        .select()
        .from(commandSchedules)
        .where(and(eq(commandSchedules.organizationId, a.orgId), query.device ? eq(commandSchedules.registryDeviceId, query.device) : undefined))
        .orderBy(commandSchedules.label);
      return rows.map((s) => ({ ...s, nextRunAt: s.enabled ? safeNext(s.cron) : null }));
    },
    { params: t.Object({ org: t.String() }), query: t.Object({ device: t.Optional(t.String({ format: "uuid" })) }), detail: { summary: "Command schedules", tags: ["commands"] } },
  )
  .post(
    "/api/orgs/:org/command-schedules",
    async ({ request, set, params, body }) => {
      const a = await access(request, set, params.org);
      if ("error" in a) return a;
      if (!body.deviceId === !body.deviceGroupId) return fail(set, 400, "pick a device or a device group");
      try {
        parseCron(body.cron);
      } catch (err) {
        return fail(set, 400, (err as Error).message);
      }
      const targets = body.deviceId
        ? await db.select().from(devices).where(and(eq(devices.id, body.deviceId), eq(devices.organization_id, a.orgId)))
        : await groupDevices(a.orgId, body.deviceGroupId!);
      if (!targets.length) return fail(set, 400, "no devices to schedule");
      for (const d of targets) if (!(await canSendTo(a as { role: string | null; userId: string }, d))) return fail(set, 403, "you can't command every device in this schedule");
      const err = await checkAction(targets[0]!, body.action);
      if (err) return fail(set, 400, err);
      const [row] = await db
        .insert(commandSchedules)
        .values({ organizationId: a.orgId, registryDeviceId: body.deviceId ?? null, deviceGroupId: body.deviceGroupId ?? null, label: body.label, cron: body.cron, action: body.action as ScheduleAction, createdBy: a.userId })
        .returning();
      set.status = 201;
      return { ...row!, nextRunAt: safeNext(row!.cron) };
    },
    {
      params: t.Object({ org: t.String() }),
      body: t.Object({ label: t.String({ minLength: 1, maxLength: 100 }), cron: t.String({ maxLength: 100 }), action: ACTION, deviceId: t.Optional(t.String({ format: "uuid" })), deviceGroupId: t.Optional(t.String({ format: "uuid" })) }),
      detail: { summary: "Create a command schedule", tags: ["commands"] },
    },
  )
  .patch(
    "/api/orgs/:org/command-schedules/:id",
    async ({ request, set, params, body }) => {
      const a = await access(request, set, params.org);
      if ("error" in a) return a;
      const [s] = await db.select().from(commandSchedules).where(and(eq(commandSchedules.id, params.id), eq(commandSchedules.organizationId, a.orgId)));
      if (!s) return fail(set, 404, "schedule not found");
      const targets = s.registryDeviceId ? await db.select().from(devices).where(eq(devices.id, s.registryDeviceId)) : await groupDevices(a.orgId, s.deviceGroupId!);
      for (const d of targets) if (!(await canSendTo(a as { role: string | null; userId: string }, d))) return fail(set, 403, "not allowed");
      if (body.cron) {
        try {
          parseCron(body.cron);
        } catch (err) {
          return fail(set, 400, (err as Error).message);
        }
      }
      if (body.action && targets[0]) {
        const err = await checkAction(targets[0], body.action);
        if (err) return fail(set, 400, err);
      }
      const [row] = await db
        .update(commandSchedules)
        .set({ ...body, action: body.action as ScheduleAction | undefined })
        .where(eq(commandSchedules.id, s.id))
        .returning();
      return { ...row!, nextRunAt: row!.enabled ? safeNext(row!.cron) : null };
    },
    { params: idP, body: t.Object({ label: t.Optional(t.String({ minLength: 1, maxLength: 100 })), cron: t.Optional(t.String({ maxLength: 100 })), action: t.Optional(ACTION), enabled: t.Optional(t.Boolean()) }), detail: { summary: "Update a command schedule", tags: ["commands"] } },
  )
  .delete(
    "/api/orgs/:org/command-schedules/:id",
    async ({ request, set, params }) => {
      const a = await access(request, set, params.org);
      if ("error" in a) return a;
      const [s] = await db.select().from(commandSchedules).where(and(eq(commandSchedules.id, params.id), eq(commandSchedules.organizationId, a.orgId)));
      if (!s) return fail(set, 404, "schedule not found");
      const targets = s.registryDeviceId ? await db.select().from(devices).where(eq(devices.id, s.registryDeviceId)) : await groupDevices(a.orgId, s.deviceGroupId!);
      for (const d of targets) if (!(await canSendTo(a as { role: string | null; userId: string }, d))) return fail(set, 403, "not allowed");
      await db.delete(commandSchedules).where(eq(commandSchedules.id, s.id));
      return { ok: true };
    },
    { params: idP, detail: { summary: "Delete a command schedule", tags: ["commands"] } },
  )
  // ---- platform: model capabilities ----
  .get(
    "/api/platform/lns/models",
    async ({ request, set }) => {
      const ctx = await requirePlatformAdmin(request, set);
      if ("error" in ctx) return ctx;
      return db.select().from(modelCapabilities).orderBy(modelCapabilities.deviceModel);
    },
    { detail: { summary: "Downlink capabilities per device model", tags: ["commands"] } },
  )
  .put(
    "/api/platform/lns/models/:model",
    async ({ request, set, params, body }) => {
      const ctx = await requirePlatformAdmin(request, set);
      if ("error" in ctx) return ctx;
      if (body.measurementFrame && !/^([0-9a-fA-F]{2})*$/.test(body.measurementFrame.prefixHex + body.measurementFrame.suffixHex)) return fail(set, 400, "prefix/suffix must be hex bytes");
      const v = { downlinkFPort: body.downlinkFPort, maxPayload: body.maxPayload, measurementFrame: body.measurementFrame, updatedAt: new Date() };
      const [row] = await db.insert(modelCapabilities).values({ deviceModel: params.model, ...v }).onConflictDoUpdate({ target: modelCapabilities.deviceModel, set: v }).returning();
      return row;
    },
    {
      params: t.Object({ model: t.String({ pattern: "^[a-z0-9_]+$" }) }),
      body: t.Object({
        downlinkFPort: t.Union([t.Integer({ minimum: 1, maximum: 223 }), t.Null()]),
        maxPayload: t.Integer({ minimum: 11, maximum: 242 }),
        measurementFrame: t.Union([
          t.Object({ fPort: t.Integer({ minimum: 1, maximum: 223 }), prefixHex: t.String({ maxLength: 64 }), countByte: t.Boolean(), suffixHex: t.String({ maxLength: 64 }), maxIds: t.Integer({ minimum: 1, maximum: 64 }) }),
          t.Null(),
        ]),
      }),
      detail: { summary: "Set a model's downlink capabilities (measurement frame from the vendor manual)", tags: ["commands"] },
    },
  );

function safeNext(cron: string) {
  try {
    return nextRun(parseCron(cron), new Date());
  } catch {
    return null;
  }
}

async function groupDevices(orgId: string, groupId: string) {
  const [g] = await db.select({ id: deviceGroups.id }).from(deviceGroups).where(and(eq(deviceGroups.id, groupId), eq(deviceGroups.organization_id, orgId)));
  if (!g) return [];
  const { deviceGroupDevices } = await import("../db/schema");
  const ids = (await db.select({ id: deviceGroupDevices.device_id }).from(deviceGroupDevices).where(eq(deviceGroupDevices.device_group_id, groupId))).map((r) => r.id);
  return ids.length ? db.select().from(devices).where(inArray(devices.id, ids)) : [];
}

// A schedule's action must make sense for its devices before it's saved.
async function checkAction(device: typeof devices.$inferSelect, action: { kind: string; command?: string }) {
  if (action.kind === "command") {
    const cmds = await availableCommands(device.device_model);
    return cmds.some((c) => c.name === action.command) ? null : `unknown command ${action.command} for ${device.device_model}`;
  }
  const codec = codecFor(device.device_model);
  if (action.kind === "rotation" && !codec?.measurementIds) return `${device.device_model} has no measurement rotation`;
  if (action.kind === "settings" && !codec?.settings) return `${device.device_model} has no settings`;
  return null;
}

export { runAction };
