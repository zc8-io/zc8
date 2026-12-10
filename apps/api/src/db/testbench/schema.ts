// Engine test bench app (DECISIONS.md D38; one org app since D43): the org's physical test benches
// (dynamometer cells), each run by a team (team_id; null = the org), the
// engines tested on them and every test run. Data itself stays in InfluxDB, read by the run's time
// window -- nothing is retagged per run:
//   - the bench's own instrumentation (the bench PC: TwinCAT/Beckhoff channels via tools/bench-agent,
//     planned) -> sensor_data, usually in the benches' own InfluxDB (read routing, D38)
//   - the engine's CAN bus (a zc2x OBU ESP32 on the engine) -> the CAN telemetry table the Race app
//     reads (D26)
//
//   benches        -- one physical bench: a fixed team asset (public.assets, type "test_bench")
//   bench_devices  -- the devices whose data belongs to a bench, with their role
//   engines        -- an engine under test (manufacturer asset, type "engine"): manufacturer/model/serial
//   runs           -- bench + engine + time window + procedure + the bench parameters at that time.
//                     At most one running run per bench; the bench PC opens/closes it, or an operator.
import { sql } from "drizzle-orm";
import { foreignKey, index, integer, pgSchema, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { organization, team, user } from "../auth/schema";
import { assets, devices } from "../schema";
import { jsonb } from "../jsonb";

export const testbenchSchema = pgSchema("testbench");

export const benches = testbenchSchema.table(
  "benches",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    teamId: uuid("team_id").references(() => team.id, { onDelete: "cascade" }), // the team that runs it; null = the org (D43)
    assetId: uuid("asset_id").notNull(),
    name: text("name").notNull(),
    // Short label painted on the cell, e.g. "B01".
    code: text("code"),
    description: text("description"),
    sort: integer("sort").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("testbench_benches_team_idx").on(t.teamId),
    foreignKey({ name: "testbench_benches_team_same_org_fk", columns: [t.organizationId, t.teamId], foreignColumns: [team.organizationId, team.id] }).onDelete("cascade"),
    foreignKey({ name: "testbench_benches_asset_same_org_fk", columns: [t.organizationId, t.assetId], foreignColumns: [assets.organization_id, assets.id] }),
  ],
);

// "bench": the bench PC / DAQ -- sensor_data. "can": a CAN monitor on the engine (zc2x OBU) -- the
// CAN telemetry table. A device belongs to at most one bench.
export const BENCH_DEVICE_ROLES = ["bench", "can"] as const;
export type BenchDeviceRole = (typeof BENCH_DEVICE_ROLES)[number];

export const benchDevices = testbenchSchema.table(
  "bench_devices",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    benchId: uuid("bench_id").notNull().references(() => benches.id, { onDelete: "cascade" }),
    deviceId: uuid("device_id").notNull(),
    role: text("role").$type<BenchDeviceRole>().notNull().default("bench"),
    label: text("label"),
  },
  (t) => [
    uniqueIndex("testbench_bench_devices_device_key").on(t.deviceId),
    index("testbench_bench_devices_bench_idx").on(t.benchId),
    foreignKey({ name: "testbench_bench_devices_device_same_org_fk", columns: [t.organizationId, t.deviceId], foreignColumns: [devices.organization_id, devices.id] }).onDelete("cascade"),
  ],
);

export const engines = testbenchSchema.table(
  "engines",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    teamId: uuid("team_id").references(() => team.id, { onDelete: "cascade" }), // the team that runs it; null = the org (D43)
    assetId: uuid("asset_id").notNull(),
    manufacturer: text("manufacturer").notNull(),
    model: text("model").notNull(),
    serial: text("serial"),
    description: text("description"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("testbench_engines_team_idx").on(t.teamId),
    foreignKey({ name: "testbench_engines_team_same_org_fk", columns: [t.organizationId, t.teamId], foreignColumns: [team.organizationId, team.id] }).onDelete("cascade"),
    foreignKey({ name: "testbench_engines_asset_same_org_fk", columns: [t.organizationId, t.assetId], foreignColumns: [assets.organization_id, assets.id] }),
  ],
);

export const RUN_STATUSES = ["running", "completed", "aborted"] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

export const runs = testbenchSchema.table(
  "runs",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    teamId: uuid("team_id").references(() => team.id, { onDelete: "cascade" }), // the team that runs it; null = the org (D43)
    benchId: uuid("bench_id").notNull().references(() => benches.id, { onDelete: "cascade" }),
    engineId: uuid("engine_id").references(() => engines.id, { onDelete: "set null" }),
    name: text("name").notNull(),
    // e.g. "endurance", "full-load curve", "steady state 3000 rpm".
    procedure: text("procedure"),
    status: text("status").$type<RunStatus>().notNull().default("running"),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    // "pc": opened by the bench PC (device token); "manual": by an operator in zc8.
    source: text("source").$type<"pc" | "manual">().notNull().default("manual"),
    startedBy: uuid("started_by").references(() => user.id, { onDelete: "set null" }),
    // The bench's parameters for this run (setpoints, calibrations, correction standard...) and the
    // ambient conditions, as reported at start -- a snapshot, never rewritten by later bench changes.
    benchParams: jsonb<Record<string, unknown>>("bench_params").notNull().default({}),
    ambient: jsonb<Record<string, unknown>>("ambient").notNull().default({}),
    notes: text("notes"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("testbench_runs_bench_idx").on(t.benchId, t.startedAt),
    index("testbench_runs_engine_idx").on(t.engineId),
    uniqueIndex("testbench_runs_one_running").on(t.benchId).where(sql`status = 'running'`),
  ],
);

export type Bench = typeof benches.$inferSelect;
export type Run = typeof runs.$inferSelect;
