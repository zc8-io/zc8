// Read-through daily rollups (DECISIONS.md D46; table rollups.device_days, src/db/rollups/schema.ts).
//
// Cache tiers of the Energy/Water Centers, fastest first:
//   1. browser   closed days per filter in localStorage (apps/web/src/lib/day-cache.ts)
//   2. API RAM   per-filter parts for seconds/hours (aggregates.ts shared) + per-day InfluxDB results
//   3. Postgres  THIS: per device, sensor type and closed local day -- survives restarts, shared by
//                every replica, rebuildable from InfluxDB at any time
//   4. InfluxDB  the only place readings are written; read as hourly/15-minute aggregates
//
// A closed day missing here is computed from InfluxDB once and stored; today is never stored (it
// still changes). src/rollups/job.ts recomputes the last days every night (late radio data) and
// fills the history the dashboards show, so a cold read after a restart is a Postgres read.
import { and, between, eq, inArray, max, sql } from "drizzle-orm";
import { addDays, dayRange } from "@zc8/types";
import { db } from "../db/client";
import { deviceDays } from "../db/rollups/schema";
import { localDayKey } from "../reports/period";
import { centerPeriod, clipClosed, counterByDay, dayStartMs, intervalAverages } from "./aggregates";

type Org = { orgId: string; orgSlug: string };
const MIN15 = 900_000;

// ── 15-minute profiles: Float32 little-endian from local midnight, NaN = no readings ───────────
export const slotsOf = (day: string) => Math.round((dayStartMs(addDays(day, 1)) - dayStartMs(day)) / MIN15);
export function encodeQ15(day: string, values: Map<number, number>): Buffer {
  const start = dayStartMs(day);
  const arr = new Float32Array(slotsOf(day)).fill(NaN);
  for (const [t, v] of values) {
    const i = Math.round((t - start) / MIN15);
    if (i >= 0 && i < arr.length) arr[i] = v;
  }
  return Buffer.from(arr.buffer);
}
export function decodeQ15(day: string, buf: Uint8Array | null): Map<number, number> {
  const out = new Map<number, number>();
  if (!buf || buf.byteLength % 4) return out;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const start = dayStartMs(day);
  for (let i = 0; i < buf.byteLength / 4; i++) {
    const v = view.getFloat32(i * 4, true);
    if (!Number.isNaN(v)) out.set(start + i * MIN15, v);
  }
  return out;
}

// Same stored value? Recomputes repeat the same InfluxDB query, but its float sums may come back in
// another order; only a real change marks a day revised (and makes browsers re-read their days).
export function sameDelta(a: number | null, b: number | null) {
  if (a === null || b === null) return a === b;
  return Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(a), Math.abs(b));
}
export function sameQ15(a: Uint8Array | null, b: Uint8Array | null) {
  if (!a || !b) return a === b;
  if (a.byteLength !== b.byteLength) return false;
  const va = new DataView(a.buffer, a.byteOffset, a.byteLength);
  const vb = new DataView(b.buffer, b.byteOffset, b.byteLength);
  for (let i = 0; i < a.byteLength / 4; i++) {
    const x = va.getFloat32(i * 4, true);
    const y = vb.getFloat32(i * 4, true);
    if (Number.isNaN(x) !== Number.isNaN(y)) return false;
    if (!Number.isNaN(x) && Math.abs(x - y) > 1e-4 * Math.max(1, Math.abs(x))) return false;
  }
  return true;
}

// ── kinds: how one (devices, sensor type, day range) is computed from InfluxDB ─────────────────
type Value = { delta: number | null; q15: Buffer | null };
type Kind = "counter" | "q15";

async function compute(org: Org, kind: Kind, ids: string[], sensorType: string, from: string, to: string, fresh: boolean): Promise<Map<string, Map<string, Value>>> {
  const out = new Map<string, Map<string, Value>>();
  if (kind === "counter") {
    const res = await counterByDay(org.orgSlug, ids, sensorType, from, to, Date.now(), fresh);
    for (const id of ids) out.set(id, new Map(dayRange(from, to).map((d) => [d, { delta: res.get(id)?.get(d) ?? null, q15: null }])));
    return out;
  }
  const res = await intervalAverages(org.orgSlug, ids, sensorType, dayStartMs(from), Math.min(Date.now(), dayStartMs(addDays(to, 1))), 900, fresh);
  for (const id of ids) {
    const byDay = new Map<string, Map<number, number>>();
    for (const [t, v] of res.get(id) ?? []) {
      const d = localDayKey(t);
      byDay.set(d, (byDay.get(d) ?? new Map()).set(t, v));
    }
    out.set(id, new Map(dayRange(from, to).map((d) => [d, { delta: null, q15: byDay.has(d) ? encodeQ15(d, byDay.get(d)!) : null }])));
  }
  return out;
}

const CHUNK = 1000;
async function insertMissing(org: Org, sensorType: string, rows: { deviceId: string; day: string; v: Value }[]) {
  for (let i = 0; i < rows.length; i += CHUNK) {
    await db
      .insert(deviceDays)
      .values(rows.slice(i, i + CHUNK).map((r) => ({ organizationId: org.orgId, deviceId: r.deviceId, sensorType, day: r.day, delta: r.v.delta, q15: r.v.q15 })))
      .onConflictDoNothing();
  }
}

// Every (device, day) value of from..to: closed days from Postgres (missing ones computed once and
// stored), today and later straight from InfluxDB.
async function readThrough(org: Org, kind: Kind, deviceIds: string[], sensorType: string, from: string, to: string) {
  const ids = [...new Set(deviceIds)];
  const out = new Map<string, Map<string, Value>>(ids.map((id) => [id, new Map()]));
  if (!ids.length || from > to) return out;
  const today = centerPeriod().today;
  const closed = clipClosed(from, to, today);
  const put = (res: Map<string, Map<string, Value>>) => {
    for (const [id, days] of res) for (const [d, v] of days) out.get(id)?.set(d, v);
  };

  const jobs: Promise<void>[] = [];
  if (closed) {
    jobs.push(
      (async () => {
        const stored = await db
          .select({ deviceId: deviceDays.deviceId, day: deviceDays.day, delta: deviceDays.delta, q15: deviceDays.q15 })
          .from(deviceDays)
          .where(and(eq(deviceDays.organizationId, org.orgId), eq(deviceDays.sensorType, sensorType), inArray(deviceDays.deviceId, ids), between(deviceDays.day, closed[0], closed[1])));
        for (const r of stored) out.get(r.deviceId)?.set(r.day, { delta: r.delta, q15: r.q15 });
        // One InfluxDB read for the missing part: the devices missing any day, over the span of
        // their missing days (usually just the newest closed day).
        const days = dayRange(closed[0], closed[1]);
        const missingIds = ids.filter((id) => days.some((d) => !out.get(id)!.has(d)));
        if (!missingIds.length) return;
        const missingDays = days.filter((d) => missingIds.some((id) => !out.get(id)!.has(d)));
        const res = await compute(org, kind, missingIds, sensorType, missingDays[0]!, missingDays.at(-1)!, false);
        const rows: { deviceId: string; day: string; v: Value }[] = [];
        for (const [id, byDay] of res) for (const [d, v] of byDay) if (!out.get(id)!.has(d)) rows.push({ deviceId: id, day: d, v });
        put(res);
        await insertMissing(org, sensorType, rows).catch((err) => console.warn("[rollups] store failed:", (err as Error).message));
      })(),
    );
  }
  const openFrom = from > today ? from : today;
  if (openFrom <= to) jobs.push(compute(org, kind, ids, sensorType, openFrom, to, false).then(put));
  await Promise.all(jobs);
  return out;
}

// Drop-in for counterByDay: increase per device and local day (days without readings omitted).
export async function dailyCounter(org: Org, deviceIds: string[], sensorType: string, from: string, to: string) {
  const res = await readThrough(org, "counter", deviceIds, sensorType, from, to);
  const out = new Map<string, Map<string, number>>();
  for (const [id, days] of res) {
    const m = new Map<string, number>();
    for (const [d, v] of days) if (v.delta !== null) m.set(d, v.delta);
    if (m.size) out.set(id, m);
  }
  return out;
}

// Drop-in for intervalAverages(..., 900): 15-minute average per device (t = interval start, ms).
export async function dailyQ15(org: Org, deviceIds: string[], sensorType: string, from: string, to: string) {
  const res = await readThrough(org, "q15", deviceIds, sensorType, from, to);
  const out = new Map<string, Map<number, number>>();
  for (const [id, days] of res) {
    const m = new Map<number, number>();
    for (const [d, v] of days) for (const [t, x] of decodeQ15(d, v.q15)) m.set(t, x);
    if (m.size) out.set(id, m);
  }
  return out;
}

// Recompute closed days from InfluxDB (bypassing every cache) and store them; a day whose value
// changed gets revised_at = now. For the nightly job and after a backfill (scripts/rollups-recompute.ts).
export async function recompute(org: Org, kind: Kind, deviceIds: string[], sensorType: string, from: string, to: string): Promise<number> {
  const range = clipClosed(from, to, centerPeriod().today);
  const ids = [...new Set(deviceIds)];
  if (!range || !ids.length) return 0;
  const [fresh, stored] = await Promise.all([
    compute(org, kind, ids, sensorType, range[0], range[1], true),
    db
      .select({ deviceId: deviceDays.deviceId, day: deviceDays.day, delta: deviceDays.delta, q15: deviceDays.q15 })
      .from(deviceDays)
      .where(and(eq(deviceDays.organizationId, org.orgId), eq(deviceDays.sensorType, sensorType), inArray(deviceDays.deviceId, ids), between(deviceDays.day, range[0], range[1]))),
  ]);
  const old = new Map(stored.map((r) => [`${r.deviceId}|${r.day}`, r]));
  let revised = 0;
  const now = new Date();
  const rows = [];
  for (const [id, days] of fresh)
    for (const [d, v] of days) {
      const prev = old.get(`${id}|${d}`);
      const changed = !!prev && !(sameDelta(prev.delta, v.delta) && sameQ15(prev.q15, v.q15));
      if (prev && !changed) continue;
      if (changed) revised++;
      rows.push({ organizationId: org.orgId, deviceId: id, sensorType, day: d, delta: v.delta, q15: v.q15, computedAt: now, revisedAt: changed ? now : null });
    }
  for (let i = 0; i < rows.length; i += CHUNK) {
    await db
      .insert(deviceDays)
      .values(rows.slice(i, i + CHUNK))
      .onConflictDoUpdate({
        target: [deviceDays.organizationId, deviceDays.deviceId, deviceDays.sensorType, deviceDays.day],
        set: { delta: sqlExcluded("delta"), q15: sqlExcluded("q15"), computedAt: sqlExcluded("computed_at"), revisedAt: sqlExcluded("revised_at") },
      });
  }
  return revised;
}

// Newest revision of the org's stored days (ms; 0 = never revised): part of the dashboards'
// signature, so a corrected day replaces the copy browsers keep.
export async function rollupRevision(orgId: string): Promise<number> {
  const [row] = await db.select({ at: max(deviceDays.revisedAt) }).from(deviceDays).where(eq(deviceDays.organizationId, orgId));
  return row?.at ? new Date(row.at).getTime() : 0;
}

const sqlExcluded = (col: string) => sql.raw(`excluded."${col}"`);
