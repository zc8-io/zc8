// Device command engine (DECISIONS.md D33). Everything a device is asked to do -- a button press, a
// schedule, an alert action, a measurement rotation, applying a settings version -- becomes a job:
// an ordered list of downlinks sent ONE PER UPLINK (Class A devices only listen right after they
// transmit), each confirmed before the next:
//
//   step k: enqueue in ChirpStack -> queued
//           txack event (services/input/lns) or "left the queue"          -> sent
//           ack event (confirmed downlinks)                                -> delivered
//           expect: the next uplink carries exactly these sensor types     -> verified
//   then step k+1; after the last: done, or back to step 0 for a rotation (repeat).
//
// A failed/expired/unverified step is retried up to 3 times, then the job fails. One job runs per
// device at a time: commands and settings first (oldest first); a rotation pauses meanwhile.
// NATS devices (transport "nats") skip jobs: the command goes straight to JetStream COMMANDS and
// services/dispatcher records its ack in public.commands.
//
// Background work across every org: owner pool, always filtered by the job's own organization_id
// (same rule as src/alerts/engine.ts). Callers from routes have already resolved the device under
// the request's RLS scope.
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lt, or } from "drizzle-orm";
import { ownerDb as db, reserveOwnerConnection } from "../db/client";
import { commands, deviceGroupDevices, devices } from "../db/schema";
import {
  type JobStep,
  type ScheduleAction,
  commandJobs,
  commandSchedules,
  commandTemplates,
  deviceConfigs,
  lnsDevices,
  lnsDownlinks,
  lnsServers,
  lnsUplinks,
  modelCapabilities,
} from "../db/lns/schema";
import { registerJob } from "../jobs/leader";
import { jetstreamClient, natsAvailable } from "../lib/nats";
import { ChirpStackError } from "./chirpstack";
import { CodecError, codecFor, encodeMeasurementPage, planRotation } from "./codecs";
import { pack, toB64 } from "./codecs/types";
import { cronMatches, parseCron } from "./cron";
import { clientFor } from "./sync";

const MAX_ATTEMPTS = 3;
const QUEUE_EXPIRY_MS = 24 * 3600_000;
const UNVERIFIED_UPLINKS = 2; // uplinks after "sent" without the expected measurements -> retry

type Device = typeof devices.$inferSelect;
type Job = typeof commandJobs.$inferSelect;
export class CommandError extends Error {}

// ---------------------------------------------------------------- resolution

export async function lnsLink(device: Pick<Device, "id" | "organization_id" | "dev_eui">) {
  const [link] = await db
    .select({ device: lnsDevices, server: lnsServers })
    .from(lnsDevices)
    .innerJoin(lnsServers, eq(lnsServers.id, lnsDevices.serverId))
    .where(
      and(
        eq(lnsDevices.organizationId, device.organization_id),
        device.dev_eui ? eq(lnsDevices.devEui, device.dev_eui.toLowerCase()) : eq(lnsDevices.registryDeviceId, device.id),
      ),
    );
  return link ?? null;
}

async function capability(model: string) {
  const [c] = await db.select().from(modelCapabilities).where(eq(modelCapabilities.deviceModel, model));
  return c ?? null;
}

export type CommandInfo = {
  name: string;
  label: string;
  transport: "lorawan" | "nats";
  params: NonNullable<ReturnType<typeof codecFor>>["actions"][number]["params"];
};

// Every command a device model offers: fixed templates (lns.command_templates) + codec actions.
export async function availableCommands(model: string): Promise<CommandInfo[]> {
  const tpl = await db.select().from(commandTemplates).where(eq(commandTemplates.deviceModel, model)).orderBy(asc(commandTemplates.name));
  return [
    ...tpl.map((t) => ({ name: t.name, label: t.label, transport: t.transport, params: [] })),
    ...(codecFor(model)?.actions ?? []).map((a) => ({ name: a.name, label: a.label, transport: "lorawan" as const, params: a.params })),
  ];
}

type Resolved = { transport: "lorawan"; step: JobStep; label: string } | { transport: "nats"; name: string; label: string; args: Record<string, string> };

async function resolveCommand(device: Device, name: string, params: Record<string, unknown> = {}): Promise<Resolved> {
  const [tpl] = await db.select().from(commandTemplates).where(and(eq(commandTemplates.deviceModel, device.device_model), eq(commandTemplates.name, name)));
  if (tpl?.transport === "nats") return { transport: "nats", name: tpl.name, label: tpl.label, args: { ...tpl.args, ...Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])) } };
  if (tpl) return { transport: "lorawan", label: tpl.label, step: { label: tpl.label, fPort: tpl.fPort, payloadB64: tpl.payloadB64, confirmed: tpl.confirmed } };
  const codec = codecFor(device.device_model);
  const action = codec?.actions.find((a) => a.name === name);
  if (!codec || !action) throw new CommandError(`unknown command ${name} for ${device.device_model}`);
  const cap = await capability(device.device_model);
  try {
    const bytes = action.encode(params);
    return { transport: "lorawan", label: action.label, step: { label: action.label, fPort: cap?.downlinkFPort ?? codec.fPort, payloadB64: toB64(bytes), confirmed: true, expect: action.expect?.(params) } };
  } catch (err) {
    if (err instanceof CodecError) throw new CommandError(err.message);
    throw err;
  }
}

// ---------------------------------------------------------------- starting work

type Start = { device: Device; userId: string | null; source: "manual" | "schedule" | "alert"; scheduleId?: string | null };

// Send a named command: a one-step job for LoRaWAN devices (advanced immediately, so the
// downlink is queued before this returns), a JetStream publish for NATS devices.
export async function sendCommand(s: Start & { name: string; params?: Record<string, unknown> }) {
  const r = await resolveCommand(s.device, s.name, s.params);
  if (r.transport === "nats") return publishNatsCommand(s.device, r.name, r.args, s.userId);
  const [job] = await db
    .insert(commandJobs)
    .values({ organizationId: s.device.organization_id, registryDeviceId: s.device.id, kind: "command", label: r.label, steps: [r.step], source: s.source, scheduleId: s.scheduleId ?? null, createdBy: s.userId })
    .returning();
  await processDevice(s.device.id);
  const [after] = await db.select().from(commandJobs).where(eq(commandJobs.id, job!.id));
  return { kind: "job" as const, job: after! };
}

async function publishNatsCommand(device: Device, name: string, args: Record<string, string>, userId: string | null) {
  if (!natsAvailable()) throw new CommandError("NATS isn't configured on this API (NATS_URL / NATS_API_CREDS)");
  const [cmd] = await db
    .insert(commands)
    .values({ organization_id: device.organization_id, device_id: device.id, name, args, expires_at: new Date(Date.now() + 3600_000), created_by: userId })
    .returning();
  const org = device.organization_id.replaceAll("-", "");
  const dev = device.id.replaceAll("-", "");
  const env = { command_id: cmd!.id, org, device: dev, name, args, issued_at: new Date().toISOString() };
  const js = await jetstreamClient();
  await js.publish(`commands.${org}.${dev}`, JSON.stringify(env), { msgID: cmd!.id, ttl: "1h" });
  await db.update(commands).set({ status: "dispatched" }).where(eq(commands.id, cmd!.id));
  return { kind: "nats" as const, commandId: cmd!.id };
}

// Start (or restart) the measurement rotation from the device's "measurements" config.
export async function startRotation(s: Start) {
  const [cfg] = await db.select().from(deviceConfigs).where(and(eq(deviceConfigs.registryDeviceId, s.device.id), eq(deviceConfigs.kind, "measurements")));
  if (!cfg) throw new CommandError("no measurement selection saved for this device");
  const codec = codecFor(s.device.device_model);
  const cap = await capability(s.device.device_model);
  if (!codec?.measurementIds) throw new CommandError(`${s.device.device_model} has no selectable measurements`);
  const frame = cap?.measurementFrame;
  if (!frame) throw new CommandError(`the ${s.device.device_model} measurement-selection frame isn't configured yet (from the vendor's manual)`);
  const d = cfg.desired as { pinned?: string[]; rotating?: string[] };
  let pages: string[][];
  try {
    pages = planRotation(d.pinned ?? [], d.rotating ?? [], frame.maxIds);
  } catch (err) {
    throw new CommandError((err as Error).message);
  }
  const steps: JobStep[] = pages.map((page, i) => ({
    label: `page ${i + 1}/${pages.length}`,
    fPort: frame.fPort,
    payloadB64: toB64(encodeMeasurementPage(frame, codec.measurementIds!, page)),
    confirmed: false,
    expect: page,
  }));
  await db
    .update(commandJobs)
    .set({ status: "cancelled", error: "replaced by a new rotation", updatedAt: new Date() })
    .where(and(eq(commandJobs.registryDeviceId, s.device.id), eq(commandJobs.kind, "rotation"), eq(commandJobs.status, "running")));
  const [job] = await db
    .insert(commandJobs)
    .values({
      organizationId: s.device.organization_id,
      registryDeviceId: s.device.id,
      kind: "rotation",
      label: `measurement rotation (${pages.length} pages)`,
      steps,
      repeat: pages.length > 1,
      configVersion: cfg.desiredVersion,
      source: s.source,
      scheduleId: s.scheduleId ?? null,
      createdBy: s.userId,
    })
    .returning();
  await processDevice(s.device.id);
  return job!;
}

// Apply the device's desired settings version: only the changes since the applied one.
export async function applySettings(s: Start) {
  const [cfg] = await db.select().from(deviceConfigs).where(and(eq(deviceConfigs.registryDeviceId, s.device.id), eq(deviceConfigs.kind, "settings")));
  if (!cfg) throw new CommandError("no settings saved for this device");
  const codec = codecFor(s.device.device_model);
  if (!codec?.settings) throw new CommandError(`${s.device.device_model} has no settings codec`);
  const cap = await capability(s.device.device_model);
  let frames: { label: string; bytes: number[] }[];
  try {
    frames = pack(codec.settings.diff(cfg.appliedVersion ? cfg.applied : null, cfg.desired), cap?.maxPayload ?? 51);
  } catch (err) {
    throw new CommandError((err as Error).message);
  }
  if (!frames.length) {
    await db.update(deviceConfigs).set({ applied: cfg.desired, appliedVersion: cfg.desiredVersion }).where(eq(deviceConfigs.id, cfg.id));
    return null;
  }
  const fPort = cap?.downlinkFPort ?? codec.fPort;
  await db
    .update(commandJobs)
    .set({ status: "cancelled", error: "replaced by a newer settings version", updatedAt: new Date() })
    .where(and(eq(commandJobs.registryDeviceId, s.device.id), eq(commandJobs.kind, "settings"), eq(commandJobs.status, "running")));
  const [job] = await db
    .insert(commandJobs)
    .values({
      organizationId: s.device.organization_id,
      registryDeviceId: s.device.id,
      kind: "settings",
      label: `settings v${cfg.desiredVersion} (${frames.length} downlink${frames.length > 1 ? "s" : ""})`,
      steps: frames.map((f) => ({ label: f.label, fPort, payloadB64: toB64(f.bytes), confirmed: true })),
      configVersion: cfg.desiredVersion,
      source: s.source,
      scheduleId: s.scheduleId ?? null,
      createdBy: s.userId,
    })
    .returning();
  await processDevice(s.device.id);
  return job!;
}

export async function cancelJob(orgId: string, jobId: string) {
  const [j] = await db
    .update(commandJobs)
    .set({ status: "cancelled", error: "cancelled", updatedAt: new Date() })
    .where(and(eq(commandJobs.id, jobId), eq(commandJobs.organizationId, orgId), eq(commandJobs.status, "running")))
    .returning({ id: commandJobs.id });
  return !!j;
}

// ---------------------------------------------------------------- the state machine

// The job that may talk to this device now: commands/settings first, then a rotation.
async function activeJob(deviceId: string): Promise<Job | null> {
  const running = await db.select().from(commandJobs).where(and(eq(commandJobs.registryDeviceId, deviceId), eq(commandJobs.status, "running"))).orderBy(asc(commandJobs.createdAt));
  return running.find((j) => j.kind !== "rotation") ?? running[0] ?? null;
}

// One processor per device across every replica and caller (route + leader tick): a session
// advisory lock on a reserved connection; a device someone else is processing is skipped.
async function processDevice(deviceId: string) {
  const conn = await reserveOwnerConnection();
  try {
    const key = `lns-device:${deviceId}`;
    const [row] = await conn`select pg_try_advisory_lock(hashtext(${key})) as ok`;
    if (!row?.ok) return;
    try {
      await processDeviceLocked(deviceId);
    } finally {
      await conn`select pg_advisory_unlock(hashtext(${key}))`;
    }
  } finally {
    conn.release();
  }
}

async function processDeviceLocked(deviceId: string) {
  const job = await activeJob(deviceId);
  if (!job) return;
  const [device] = await db.select().from(devices).where(eq(devices.id, deviceId));
  if (!device) return;
  const link = await lnsLink(device);
  if (!link) return finish(job, "failed", "device isn't linked to a LoRaWAN network server device");
  try {
    await advance(job, device, link);
  } catch (err) {
    console.warn(`[commands] job ${job.id}:`, (err as Error).message);
  }
}

async function advance(job: Job, device: Device, link: NonNullable<Awaited<ReturnType<typeof lnsLink>>>) {
  const step = job.steps[job.step];
  if (!step) return finish(job, "done");
  const [dl] = await db
    .select()
    .from(lnsDownlinks)
    .where(and(eq(lnsDownlinks.jobId, job.id), eq(lnsDownlinks.jobStep, job.step), gt(lnsDownlinks.createdAt, new Date(job.updatedAt.getTime() - 1))))
    .orderBy(desc(lnsDownlinks.createdAt))
    .limit(1);

  if (!dl) return enqueue(job, device, link, step);

  if (dl.status === "queued") {
    // Without ChirpStack events, "left the queue" is how we learn it was transmitted.
    if (dl.queueItemId) {
      const q = await clientFor(link.server).queue(link.device.devEui).catch(() => null);
      if (q && !q.some((x) => x.id === dl.queueItemId)) {
        await db.update(lnsDownlinks).set({ status: "sent", sentAt: new Date(), updatedAt: new Date() }).where(eq(lnsDownlinks.id, dl.id));
        return;
      }
    }
    if (Date.now() - dl.createdAt.getTime() > QUEUE_EXPIRY_MS) {
      await db.update(lnsDownlinks).set({ status: "expired", error: "not transmitted within 24 h", updatedAt: new Date() }).where(eq(lnsDownlinks.id, dl.id));
      return retry(job, "downlink expired in the network server queue");
    }
    return;
  }
  if (dl.status === "failed" || dl.status === "expired") return retry(job, dl.error ?? dl.status);

  // sent or delivered
  const since = dl.sentAt ?? dl.updatedAt;
  const ups = await db
    .select({ sensorTypes: lnsUplinks.sensorTypes })
    .from(lnsUplinks)
    .where(and(eq(lnsUplinks.lnsDeviceId, link.device.id), gt(lnsUplinks.receivedAt, since)))
    .orderBy(asc(lnsUplinks.receivedAt))
    .limit(UNVERIFIED_UPLINKS);
  if (step.expect?.length) {
    if (ups.some((u) => step.expect!.every((s) => u.sensorTypes.includes(s)))) return next(job);
    if (ups.length >= UNVERIFIED_UPLINKS) return retry(job, `uplinks after the downlink don't carry ${step.expect.join(", ")}`);
    // No uplink events at all for this server: we can't verify; accept "sent".
    if (!link.server.mqttUrl) return next(job);
    return;
  }
  if (dl.status === "delivered" || !step.confirmed || !link.server.mqttUrl) return next(job);
  if (ups.length >= UNVERIFIED_UPLINKS) return retry(job, "the device didn't acknowledge the downlink");
}

async function enqueue(job: Job, device: Device, link: NonNullable<Awaited<ReturnType<typeof lnsLink>>>, step: JobStep) {
  const [row] = await db
    .insert(lnsDownlinks)
    .values({
      organizationId: job.organizationId,
      serverId: link.server.id,
      lnsDeviceId: link.device.id,
      registryDeviceId: device.id,
      devEui: link.device.devEui,
      command: `${job.label}: ${step.label}`,
      fPort: step.fPort,
      payloadB64: step.payloadB64,
      confirmed: step.confirmed,
      jobId: job.id,
      jobStep: job.step,
      requestedBy: job.createdBy,
    })
    .returning();
  try {
    const id = await clientFor(link.server).enqueue(link.device.devEui, step.fPort, Uint8Array.from(Buffer.from(step.payloadB64, "base64")), step.confirmed);
    await db.update(lnsDownlinks).set({ queueItemId: id, updatedAt: new Date() }).where(eq(lnsDownlinks.id, row!.id));
  } catch (err) {
    const msg = err instanceof ChirpStackError ? `ChirpStack: ${err.message}` : (err as Error).message;
    await db.update(lnsDownlinks).set({ status: "failed", error: msg, updatedAt: new Date() }).where(eq(lnsDownlinks.id, row!.id));
  }
}

async function next(job: Job) {
  const last = job.step + 1 >= job.steps.length;
  if (last && !job.repeat) return finish(job, "done");
  await db
    .update(commandJobs)
    .set({ step: last ? 0 : job.step + 1, cycles: last ? job.cycles + 1 : job.cycles, attempts: 0, error: null, updatedAt: new Date() })
    .where(and(eq(commandJobs.id, job.id), eq(commandJobs.status, "running")));
}

async function retry(job: Job, error: string) {
  if (job.attempts + 1 >= MAX_ATTEMPTS) return finish(job, "failed", `${job.steps[job.step]?.label}: ${error}`);
  // Bumping updatedAt makes the next tick enqueue a fresh downlink for this step.
  await db.update(commandJobs).set({ attempts: job.attempts + 1, error, updatedAt: new Date() }).where(eq(commandJobs.id, job.id));
}

async function finish(job: Job, status: "done" | "failed", error?: string) {
  await db.update(commandJobs).set({ status, error: error ?? null, updatedAt: new Date() }).where(and(eq(commandJobs.id, job.id), eq(commandJobs.status, "running")));
  if (status === "done" && job.kind === "settings" && job.configVersion) {
    const [cfg] = await db.select().from(deviceConfigs).where(and(eq(deviceConfigs.registryDeviceId, job.registryDeviceId), eq(deviceConfigs.kind, "settings")));
    // Applied = what this job sent; if the desired doc moved on meanwhile, that newer version
    // still needs its own job.
    if (cfg && cfg.desiredVersion === job.configVersion) await db.update(deviceConfigs).set({ applied: cfg.desired, appliedVersion: cfg.desiredVersion }).where(eq(deviceConfigs.id, cfg.id));
  }
  if (job.kind === "rotation" && job.configVersion && status === "done") {
    await db.update(deviceConfigs).set({ appliedVersion: job.configVersion }).where(and(eq(deviceConfigs.registryDeviceId, job.registryDeviceId), eq(deviceConfigs.kind, "measurements")));
  }
}

// ---------------------------------------------------------------- schedules

async function runSchedules(now: Date) {
  const minute = new Date(Math.floor(now.getTime() / 60_000) * 60_000);
  const due = await db.select().from(commandSchedules).where(eq(commandSchedules.enabled, true));
  for (const s of due) {
    let cron;
    try {
      cron = parseCron(s.cron);
    } catch {
      continue;
    }
    if (!cronMatches(cron, minute) || (s.lastRunAt && s.lastRunAt >= minute)) continue;
    // Claim the minute (another leader tick can't run it twice).
    const [claimed] = await db
      .update(commandSchedules)
      .set({ lastRunAt: minute })
      .where(and(eq(commandSchedules.id, s.id), or(isNull(commandSchedules.lastRunAt), lt(commandSchedules.lastRunAt, minute))))
      .returning({ id: commandSchedules.id });
    if (!claimed) continue;
    const ids = s.registryDeviceId
      ? [s.registryDeviceId]
      : s.deviceGroupId
        ? (await db.select({ id: deviceGroupDevices.device_id }).from(deviceGroupDevices).where(eq(deviceGroupDevices.device_group_id, s.deviceGroupId))).map((r) => r.id)
        : [];
    if (!ids.length) continue;
    const targets = await db.select().from(devices).where(and(eq(devices.organization_id, s.organizationId), inArray(devices.id, ids)));
    for (const device of targets) {
      await runAction(device, s.action, { userId: s.createdBy, source: "schedule", scheduleId: s.id }).catch((err) =>
        console.warn(`[commands] schedule ${s.label} on ${device.id}:`, (err as Error).message),
      );
    }
  }
}

export async function runAction(device: Device, action: ScheduleAction | { kind: "command"; command: string; params?: Record<string, unknown> }, o: { userId: string | null; source: "schedule" | "alert" | "manual"; scheduleId?: string | null }) {
  const start = { device, userId: o.userId, source: o.source, scheduleId: o.scheduleId ?? null } as const;
  if (action.kind === "command") return sendCommand({ ...start, name: action.command, params: action.params });
  if (action.kind === "rotation") {
    const running = await db.select({ id: commandJobs.id }).from(commandJobs).where(and(eq(commandJobs.registryDeviceId, device.id), eq(commandJobs.kind, "rotation"), eq(commandJobs.status, "running")));
    return running.length ? null : startRotation(start);
  }
  return applySettings(start);
}

// ---------------------------------------------------------------- the loop

// Exported for tests: one pass over a single device.
export const processDeviceForTest = processDevice;

export async function tick() {
  await runSchedules(new Date());
  const ids = await db.selectDistinct({ id: commandJobs.registryDeviceId }).from(commandJobs).where(and(eq(commandJobs.status, "running"), isNotNull(commandJobs.registryDeviceId)));
  for (const { id } of ids) await processDevice(id);
}

registerJob({ name: "lns-commands", everyMs: 10_000, run: tick });
