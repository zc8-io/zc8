// Sensor types a device never sends are switched off by zc8 itself, and back on when they show up
// (DECISIONS.md D62). The model catalog registers every type a model *can* measure; a KS3000 sends
// the ~10 it is set to, so the rest would stay empty forever in tables, charts and pickers.
//
//   markNeverReported  devices that report (a reading in the last 7 days, KV LAST or InfluxDB): each
//                      of their active sensors whose type has no reading in that window -> allow =
//                      false, inactive_reason = "never_reported". Silent devices are left alone (no
//                      way to tell which types they will send); Modbus/IO channel sensors too (the
//                      legacy writer drops an inactive channel's reading, so it could never return).
//   reactivate         every hour (leader job): those sensors whose type was read since -> back on.
// An inactive plain sensor's readings are still stored (the NATS parser doesn't read sensors.allow at all;
// the deleted direct MQTT writer kept unresolved records without the sensor_id tag), which is what lets reactivate see them. Switched by hand = reason null,
// never touched again by this file.
import { and, eq, inArray } from "drizzle-orm";
import { ownerDb } from "../db/client";
import { devices, modbusChannels, sensors } from "../db/schema";
import { organization } from "../db/auth/schema";
import { queryLatest } from "../routes/timeseries";
import { lastStatesOf } from "../live/last";
import { registerJob } from "../jobs/leader";

export const NEVER_REPORTED = "never_reported";
const WINDOW = 7 * 86_400_000;

// (device|type) pairs read in [now - windowMs, now], from KV LAST and InfluxDB.
async function readPairs(orgSlug: string, deviceIds: string[], windowMs: number) {
  const now = Date.now();
  const pairs = new Set<string>();
  const reporting = new Set<string>();
  const nats = await lastStatesOf(orgSlug, deviceIds);
  for (const [d, st] of nats ?? []) {
    for (const [type, x] of st.values) {
      if (now - x.t > windowMs) continue;
      pairs.add(`${d}|${type}`);
      reporting.add(d);
    }
  }
  for (const r of await queryLatest(orgSlug, { deviceIds, start: now - windowMs, end: now + 60_000 })) {
    pairs.add(`${r.deviceId}|${r.sensorType}`);
    reporting.add(r.deviceId);
  }
  return { pairs, reporting };
}

const orgsOf = () => ownerDb.select({ id: organization.id, slug: organization.slug }).from(organization);

// Deliberate cross-org pass (ownerDb): a platform job, each org read through its own InfluxDB target.
export async function markNeverReported(opts: { orgSlug?: string; dryRun?: boolean } = {}) {
  const out: { org: string; reporting: number; marked: number; byModel: Record<string, number> }[] = [];
  for (const org of await orgsOf()) {
    if (opts.orgSlug && org.slug !== opts.orgSlug) continue;
    const devs = await ownerDb.select({ id: devices.id, model: devices.device_model }).from(devices).where(eq(devices.organization_id, org.id));
    if (!devs.length) continue;
    const { pairs, reporting } = await readPairs(org.slug, devs.map((d) => d.id), WINDOW);
    if (!reporting.size) continue;
    const channelSensors = new Set((await ownerDb.select({ s: modbusChannels.sensor_id }).from(modbusChannels)).map((r) => r.s));
    const cand = await ownerDb
      .select({ id: sensors.id, device: sensors.device_id, type: sensors.sensor_type })
      .from(sensors)
      .where(and(eq(sensors.organization_id, org.id), eq(sensors.allow, true), inArray(sensors.device_id, [...reporting])));
    const off = cand.filter((s) => !channelSensors.has(s.id) && !pairs.has(`${s.device}|${s.type}`));
    const model = new Map(devs.map((d) => [d.id, d.model]));
    const byModel: Record<string, number> = {};
    for (const s of off) byModel[model.get(s.device) ?? "?"] = (byModel[model.get(s.device) ?? "?"] ?? 0) + 1;
    if (!opts.dryRun && off.length) {
      for (let i = 0; i < off.length; i += 500) {
        await ownerDb
          .update(sensors)
          .set({ allow: false, inactive_reason: NEVER_REPORTED, updated_at: new Date() })
          .where(inArray(sensors.id, off.slice(i, i + 500).map((s) => s.id)));
      }
    }
    out.push({ org: org.slug, reporting: reporting.size, marked: off.length, byModel });
  }
  return out;
}

export async function reactivate(windowMs = 2 * 3_600_000) {
  let turnedOn = 0;
  for (const org of await orgsOf()) {
    const off = await ownerDb
      .select({ id: sensors.id, device: sensors.device_id, type: sensors.sensor_type })
      .from(sensors)
      .where(and(eq(sensors.organization_id, org.id), eq(sensors.allow, false), eq(sensors.inactive_reason, NEVER_REPORTED)));
    if (!off.length) continue;
    const { pairs } = await readPairs(org.slug, [...new Set(off.map((s) => s.device))], windowMs);
    const on = off.filter((s) => pairs.has(`${s.device}|${s.type}`)).map((s) => s.id);
    if (on.length) {
      await ownerDb.update(sensors).set({ allow: true, inactive_reason: null, updated_at: new Date() }).where(inArray(sensors.id, on));
      console.log(`[sensors] ${org.slug}: ${on.length} sensor(s) read again, switched back on`);
      turnedOn += on.length;
    }
  }
  return turnedOn;
}

// Hourly; the 2-hour window overlaps runs so a reading is never missed between two of them.
registerJob({ name: "sensors-reactivate", everyMs: 3_600_000, run: async () => void (await reactivate()) });
