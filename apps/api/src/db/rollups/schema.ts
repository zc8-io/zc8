// Daily rollups of iot_sensors (DECISIONS.md D46): the most-read summaries of InfluxDB data, kept
// so a closed day is computed from raw history ONCE instead of on every cold read. InfluxDB stays the
// only place readings are written; this is a derived, rebuildable copy of small per-day numbers
// (src/data/rollups.ts reads through it, src/rollups/job.ts keeps it fresh).
//
//   device_days -- one row per (device, sensor_type, local day):
//     delta  counter increase that day (energy_a_plus kWh, pulse_count pulses) -- the same rule as
//            reports' usage(), see src/data/aggregates.ts increasesByDay; null = no readings
//     q15    15-minute averages from local midnight, Float32 little-endian, NaN = no readings
//            (power_p_total: the demand card needs the peak of the SUM of the meters on screen,
//            which no per-meter daily number can give); 96 slots = 384 bytes
//     revised_at  set when a recompute CHANGED a stored day (late radio data, SD-card backfill):
//            part of the dashboards' signature, so browsers drop their cached days
// About 0.5 KB per energy meter-day, 0.1 KB per water meter-day: ~25 MB/year for 100 + 100 meters.
import { sql } from "drizzle-orm";
import { date, doublePrecision, foreignKey, index, pgSchema, primaryKey, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { organization } from "../auth/schema";
import { bytea } from "../content/schema";
import { devices } from "../schema";

export const rollupsSchema = pgSchema("rollups");

export const deviceDays = rollupsSchema.table(
  "device_days",
  {
    organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    deviceId: uuid("device_id").notNull(),
    sensorType: text("sensor_type").notNull(),
    day: date("day", { mode: "string" }).notNull(),
    delta: doublePrecision("delta"),
    q15: bytea("q15"),
    computedAt: timestamp("computed_at", { withTimezone: true }).notNull().default(sql`now()`),
    revisedAt: timestamp("revised_at", { withTimezone: true }),
  },
  (t) => [
    primaryKey({ name: "device_days_pkey", columns: [t.organizationId, t.deviceId, t.sensorType, t.day] }),
    foreignKey({ name: "device_days_device_fk", columns: [t.organizationId, t.deviceId], foreignColumns: [devices.organization_id, devices.id] }).onDelete("cascade"),
    index("device_days_revised_idx").on(t.organizationId, t.revisedAt),
  ],
);
