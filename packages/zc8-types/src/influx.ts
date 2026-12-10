// InfluxDB 3 integration (apps/docs/src/content/docs/engineering/influxdb.md, D79): the kinds of data
// ("data classes") and the databases each one gets. One InfluxDB instance per class by default, each
// with a main database (decoded readings) and an audit database (raw frames); several classes may share
// one instance on small installs (InfluxDB 3 Core: at most 5 databases per instance).
//
// Retention is fixed when a database is created (Core has no way to change it afterwards). These are the
// defaults zc8 offers; the retention really belongs to each database, chosen when it's created.

export const DATA_CLASSES = {
  iot: { main: "365d", audit: "90d" }, // campus sensors: meters, comfort, water, soil
  ev: { main: "365d", audit: "90d" }, // xEV chargers' meter readings (sessions and billing live in PostgreSQL)
  vehicle: { main: "90d", audit: "90d" }, // CAN telemetry, 10-1000 Hz
  testbench: { main: "90d", audit: "90d" }, // Engine Test Benches' channels, 1-100 Hz (similar volume to vehicles)
  manufacturing: { main: "365d", audit: "90d" }, // production/assembly lines: stations, cycles, torque (default; set per server)
  weblab: { main: "90d", audit: "90d" }, // WebLab rigs' ESP32s (can be an edge instance)
} as const;
export type DataClass = keyof typeof DATA_CLASSES;
export const DATA_CLASS_CODES = ["iot", "ev", "vehicle", "testbench", "manufacturing", "weblab"] as const satisfies readonly DataClass[];

// What a database holds: decoded readings (main), raw frames (audit), or a downsampled long history
// of a short-retention class (archive; written by a later downsampler).
export const INFLUX_DB_ROLES = ["main", "audit", "archive"] as const;
export type InfluxDbRole = (typeof INFLUX_DB_ROLES)[number];

// Kinds of InfluxDB 3 server. Only Core is built; the others are planned (database-scoped tokens,
// changeable retention, Flight SQL reads for the cloud ones).
export const INFLUX_FLAVORS = ["core"] as const;
export type InfluxFlavor = (typeof INFLUX_FLAVORS)[number];

// The database names zc8 gives a class's layout: "iot" + "audit_iot".
export const influxDbName = (cls: DataClass, role: InfluxDbRole) => (role === "main" ? cls : `${role}_${cls}`);

// InfluxDB 3 database names: letters, digits, "_" and "-", starting with a letter or digit, up to 64.
export const INFLUX_DB_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

// Retention as InfluxDB 3 takes it ("90d", "12h", "2w"); empty = keep forever.
export const INFLUX_RETENTION = /^[1-9][0-9]{0,4}(h|d|w)$/;
