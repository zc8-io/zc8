// WebLab control sessions and commands (DECISIONS.md D36): one controller per rig, a queue behind
// it that advances on its own (FIFO by position) unless a lead reorders it, grants it to someone,
// extends or revokes. Whenever a session ends the rig's safe state is applied and the epoch bumps,
// so a late command from the previous controller is refused here and ignored by the rig.
//
// These run from requests *and* from timers (a session's expiry), so they use the owner pool in
// their own transaction, always addressed by a rig id the caller already resolved within its org
// (the routes go through the tenant-scoped db first). The rig row is locked FOR UPDATE: every queue
// change for one rig is serialized, whichever replica or timer makes it.
import { and, asc, eq, inArray, lt, sql } from "drizzle-orm";
import { ownerDb } from "../db/client";
import { type EndReason, type Rig, commands, rigs, sessions } from "../db/weblab/schema";
import { jetstreamClient, natsAvailable } from "../lib/nats";
import { KINDS, validateChange } from "./kinds";
import { ensureRig, notifyState, scheduleExpiry, setParams } from "./hub";

type Tx = Parameters<Parameters<typeof ownerDb.transaction>[0]>[0];

export class ControlError extends Error {
  constructor(
    message: string,
    public status = 409,
  ) {
    super(message);
  }
}

async function lockRig(tx: Tx, rigId: string) {
  const [rig] = await tx.select().from(rigs).where(eq(rigs.id, rigId)).for("update");
  if (!rig) throw new ControlError("rig not found", 404);
  ensureRig(rig);
  return rig;
}

const activeOf = async (tx: Tx, rigId: string) => (await tx.select().from(sessions).where(and(eq(sessions.rigId, rigId), eq(sessions.status, "active"))))[0];

// Hand parameters to the rig. Simulated rigs apply at once; device rigs get a JetStream command
// (commands.{org}.{device}, 15 s TTL so a stale setpoint is never retried later).
async function deliver(rig: Rig, change: Record<string, unknown>, epoch: number, commandId: string): Promise<{ status: "applied" | "sent"; latencyMs: number }> {
  const t0 = performance.now();
  if (rig.driver === "sim") {
    ensureRig(rig);
    setParams(rig.id, change);
    return { status: "applied", latencyMs: Math.round(performance.now() - t0) };
  }
  if (!rig.deviceId) throw new ControlError("this rig has no device yet", 400);
  if (!natsAvailable()) throw new ControlError("NATS isn't configured on this API (NATS_URL / NATS_API_CREDS)", 503);
  const org = rig.organizationId.replaceAll("-", "");
  const dev = rig.deviceId.replaceAll("-", "");
  const env = { command_id: commandId, org, device: dev, name: "weblab.params", args: { epoch: String(epoch), params: JSON.stringify(change) }, issued_at: new Date().toISOString() };
  const js = await jetstreamClient();
  await js.publish(`commands.${org}.${dev}`, JSON.stringify(env), { msgID: commandId, ttl: "15s" });
  return { status: "sent", latencyMs: Math.round(performance.now() - t0) };
}

async function applyChange(tx: Tx, rig: Rig, change: Record<string, unknown>, epoch: number, sessionId: string | null, userId: string | null) {
  const id = Bun.randomUUIDv7();
  let status: "applied" | "sent" | "failed" = "failed";
  let latencyMs: number | null = null;
  let error: string | null = null;
  try {
    ({ status, latencyMs } = await deliver(rig, change, epoch, id));
  } catch (err) {
    error = (err as Error).message;
  }
  await tx.insert(commands).values({ id, organizationId: rig.organizationId, rigId: rig.id, sessionId, userId, epoch, change, status, error, latencyMs });
  if (status !== "failed") {
    const params = { ...KINDS[rig.kind].defaults, ...rig.params, ...change };
    await tx.update(rigs).set({ params }).where(eq(rigs.id, rig.id));
    rig.params = params;
  }
  if (error && userId) throw new ControlError(error, 502);
  return { id, status, latencyMs };
}

// End the active session (if any) with the safe state and a new epoch.
async function endActive(tx: Tx, rig: Rig, reason: EndReason, by: string | null) {
  const active = await activeOf(tx, rig.id);
  if (!active) return false;
  await tx.update(sessions).set({ status: "ended", endedAt: new Date(), endReason: reason, endedBy: by }).where(eq(sessions.id, active.id));
  rig.epoch += 1;
  await tx.update(rigs).set({ epoch: rig.epoch }).where(eq(rigs.id, rig.id));
  await applyChange(tx, rig, KINDS[rig.kind].safe, rig.epoch, null, null);
  return true;
}

async function activate(tx: Tx, rig: Rig, sessionId: string, grantedBy: string | null) {
  rig.epoch += 1;
  await tx.update(rigs).set({ epoch: rig.epoch }).where(eq(rigs.id, rig.id));
  const now = new Date();
  await tx
    .update(sessions)
    .set({ status: "active", epoch: rig.epoch, startedAt: now, expiresAt: new Date(now.getTime() + rig.sessionMinutes * 60_000), grantedBy })
    .where(eq(sessions.id, sessionId));
  // The whole parameter set under the new epoch: the rig (an ESP32 that may have rebooted into its
  // safe state) then runs exactly what the controller's page shows.
  await applyChange(tx, rig, { ...KINDS[rig.kind].defaults, ...rig.params }, rig.epoch, sessionId, null);
}

// Expired active session -> ended; free rig -> the first in the queue takes it.
async function advanceLocked(tx: Tx, rig: Rig) {
  const active = await activeOf(tx, rig.id);
  if (active && active.expiresAt && active.expiresAt.getTime() <= Date.now()) await endActive(tx, rig, "expired", null);
  else if (active) return;
  if (!rig.enabled) return;
  const [next] = await tx.select().from(sessions).where(and(eq(sessions.rigId, rig.id), eq(sessions.status, "queued"))).orderBy(asc(sessions.position), asc(sessions.requestedAt)).limit(1);
  if (next) await activate(tx, rig, next.id, null);
}

// Run a queue change in one transaction, then tell watchers and re-arm the expiry timer.
async function mutate<T>(rigId: string, fn: (tx: Tx, rig: Rig) => Promise<T>): Promise<T> {
  const out = await ownerDb.transaction(async (tx) => {
    const rig = await lockRig(tx, rigId);
    const r = await fn(tx, rig);
    await advanceLocked(tx, rig);
    const active = await activeOf(tx, rigId);
    return { r, expiresAt: active?.expiresAt ?? null };
  });
  scheduleExpiry(rigId, out.expiresAt);
  notifyState(rigId);
  return out.r;
}

export const advance = (rigId: string) => mutate(rigId, async () => undefined);

export function requestControl(rigId: string, orgId: string, userId: string) {
  return mutate(rigId, async (tx, rig) => {
    if (!rig.enabled) throw new ControlError("this rig is switched off");
    const [open] = await tx.select().from(sessions).where(and(eq(sessions.rigId, rigId), eq(sessions.userId, userId), inArray(sessions.status, ["queued", "active"])));
    if (open) return open.id;
    const [{ max }] = (await tx.select({ max: sql<number>`coalesce(max(${sessions.position}), 0)` }).from(sessions).where(and(eq(sessions.rigId, rigId), eq(sessions.status, "queued")))) as [{ max: number }];
    const [row] = await tx.insert(sessions).values({ organizationId: orgId, rigId, userId, position: Number(max) + 1 }).returning({ id: sessions.id });
    return row!.id;
  });
}

// The user leaves: out of the queue, or gives control back.
export function leave(rigId: string, userId: string) {
  return mutate(rigId, async (tx, rig) => {
    const [open] = await tx.select().from(sessions).where(and(eq(sessions.rigId, rigId), eq(sessions.userId, userId), inArray(sessions.status, ["queued", "active"])));
    if (!open) return;
    if (open.status === "active") await endActive(tx, rig, "released", null);
    else await tx.update(sessions).set({ status: "ended", endedAt: new Date(), endReason: "left" }).where(eq(sessions.id, open.id));
  });
}

// Leads / org admins.
export function revoke(rigId: string, by: string) {
  return mutate(rigId, async (tx, rig) => {
    if (!(await endActive(tx, rig, "revoked", by))) throw new ControlError("nobody is in control");
  });
}

export function grant(rigId: string, sessionId: string, by: string) {
  return mutate(rigId, async (tx, rig) => {
    const [s] = await tx.select().from(sessions).where(and(eq(sessions.id, sessionId), eq(sessions.rigId, rigId), eq(sessions.status, "queued")));
    if (!s) throw new ControlError("that person isn't in the queue any more");
    await endActive(tx, rig, "passed", by);
    await activate(tx, rig, s.id, by);
  });
}

export function removeFromQueue(rigId: string, sessionId: string, by: string) {
  return mutate(rigId, async (tx) => {
    await tx.update(sessions).set({ status: "ended", endedAt: new Date(), endReason: "removed", endedBy: by }).where(and(eq(sessions.id, sessionId), eq(sessions.rigId, rigId), eq(sessions.status, "queued")));
  });
}

export function reorderQueue(rigId: string, ids: string[]) {
  return mutate(rigId, async (tx) => {
    const queued = await tx.select({ id: sessions.id }).from(sessions).where(and(eq(sessions.rigId, rigId), eq(sessions.status, "queued")));
    const known = new Set(queued.map((q) => q.id));
    // Listed first, in the given order; anyone not listed (joined meanwhile) keeps their place after.
    const order = [...ids.filter((id) => known.has(id)), ...queued.map((q) => q.id).filter((id) => !ids.includes(id))];
    for (const [i, id] of order.entries()) await tx.update(sessions).set({ position: i + 1 }).where(eq(sessions.id, id));
  });
}

export function extend(rigId: string, minutes: number) {
  return mutate(rigId, async (tx) => {
    const active = await activeOf(tx, rigId);
    if (!active?.expiresAt) throw new ControlError("nobody is in control");
    await tx.update(sessions).set({ expiresAt: new Date(active.expiresAt.getTime() + minutes * 60_000) }).where(eq(sessions.id, active.id));
  });
}

// A parameter change from the controller. `epoch` is what the page was given with its session: a
// change made under an older session (revoked/expired meanwhile) is refused.
export function sendCommand(rigId: string, userId: string, epoch: number, change: Record<string, unknown>) {
  return mutate(rigId, async (tx, rig) => {
    const active = await activeOf(tx, rigId);
    if (!active || active.userId !== userId) throw new ControlError("you are not in control of this rig", 403);
    if (active.expiresAt && active.expiresAt.getTime() <= Date.now()) throw new ControlError("your control session has ended", 403);
    if (active.epoch !== epoch || rig.epoch !== epoch) throw new ControlError("your control session has changed; reload", 409);
    const v = validateChange(rig.kind, change);
    if ("error" in v) throw new ControlError(v.error, 400);
    return applyChange(tx, rig, v.ok, epoch, active.id, userId);
  });
}

// Backstop for the in-process expiry timers (a restart loses them): any rig whose session ran out.
export async function expireOverdue() {
  const due = await ownerDb.select({ rigId: sessions.rigId }).from(sessions).where(and(eq(sessions.status, "active"), lt(sessions.expiresAt, new Date())));
  for (const d of due) await advance(d.rigId).catch((err) => console.error("[weblab] advance failed:", err));
}
