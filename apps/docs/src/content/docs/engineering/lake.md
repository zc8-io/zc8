---
title: "Data lake"
description: "Every reading kept long-term in Apache Iceberg (D89): the writer, the tables, retention, the query layer, exports and how to run it."
---

The lake keeps every reading for years, in an open format that other tools can read directly (D89).
InfluxDB keeps only the recent raw window, which serves dashboards, alerts and recent charts (D95: 7 days, reads switch to the lake after `lake.influxDays` = 3; the code default is still 90 until an install's backfill is checked).

| Piece | What it is | Where |
| --- | --- | --- |
| **Format** | Apache Iceberg tables. The files are plain Parquet (zstd), split by org, retention class and day. | the bucket's `warehouse/` folder |
| **Catalog** | **Lakekeeper**, an Iceberg REST catalog. It records each table's current version and keeps its own small Postgres. | `lakekeeper:8181` (in-cluster only) |
| **Files** | An S3 bucket: Garage locally and on one machine, Rook-Ceph RGW in Kubernetes, later dedicated Garage VMs. **Never on the InfluxDB VM.** The bucket is part of the off-site backup. | bucket `lake` |
| **Writer** | `services/output/lake` (Go, iceberg-go). **Exactly one runs.** | `lake` |
| **Readers** | The API, through DuckDB, and any engine that speaks Iceberg: DuckDB, Spark, Trino, Snowflake, BigQuery. | |

## Tables (namespace `zc8`)

| Table | Content |
| --- | --- |
| `readings` | One row per reading. Columns: `org`, `team`, `device_id`, `sensor_type`, `retention_class`, `data_class`, `device_model`, `provider`, `dev_eui`, `asset_id`, `sensor_id`, `time` (UTC, µs), `value_float` / `value_int` / `value_bool`, `event_id`. Partitioned by `org`, `retention_class`, `day(time)`. |
| `devices`, `device_models`, `sensor_types`, `assets`, `installations`, `teams`, `organizations` | **Context**, exported from Postgres every hour. A table is overwritten only when its contents changed. Sensor types carry their SI unit (D86). Only descriptive columns are exported: no metadata, credentials or tokens. |

**Ids are canonical UUIDs (with dashes)**, so readings join with Postgres and with the context tables.

**Retention class:**
- `personal` when the sensor type describes people. That covers presence, occupancy, people counting, the bed radar and location (`Personal` in `packages/go-parse/record/units.go`).
- Otherwise it's the data class (D79), with `iot` as the default.

## The writer

The writer is a durable consumer `out-lake` on all of `DATA`, using the `outputs` NATS user.
- **Batching:** readings are buffered and committed as one Iceberg snapshot every `LAKE_FLUSH_EVERY` (10 min) or every `LAKE_FLUSH_ROWS` (200,000), then acknowledged.
- **No duplicates:** the stream sequence of the last committed message is saved on the table (`zc8.data-seq`) **in the same commit**. Messages redelivered after a crash between commit and acknowledgement are therefore skipped.
- **One writer:** a Postgres advisory lock makes a second copy wait instead of consuming. Two writers would each skip what the other had fetched but not yet committed. Helm runs it with `replicas: 1, strategy: Recreate`.

**Background work:**
- **Context export:** hourly.
- **Maintenance:** daily, in this order:
  1. delete rows with an empty `sensor_type`;
  2. apply retention;
  3. delete the data of orgs that left;
  4. compact into files of about 128 MiB;
  5. expire snapshots (older than 7 days, keeping the last 10).
- **Data exports:** hourly (see below).

**Metrics:** `zc8_lake_rows_written_total`, `zc8_lake_commits_total`, `zc8_lake_commit_errors_total`, `zc8_lake_commit_seconds`, `zc8_lake_exports_total`, `zc8_lake_export_bytes_total`.

## Retention (D89)

These are the **raw-reading** periods per retention class. They are platform maximums; an org may set shorter ones.

| Class | Raw readings | After that |
| --- | --- | --- |
| `iot`, `ev`, `manufacturing` (environment, energy, water, production) | 5 years | daily summaries in Postgres |
| `vehicle`, `testbench`, `weblab` | 2 years | summaries |
| `personal` | 1 year | summaries with no link to a person |

**Settings:**
- **Platform:** `lake.retentionDays` overrides the defaults, e.g. `{"personal":365}`.
- **Org:** `lake.retentionDays` counts only where it is shorter than the platform's.
- **Legal hold:** `lake.legalHolds` (platform) is a JSON list of `{"org": "<uuid>"|null, "class": "<class>"|null, "note": "…"}`. Nothing a hold covers is deleted.

Cutoffs fall on day boundaries, so retention drops whole partition files.

**When an org leaves (it no longer exists):**
- the day it was first missed is stored on the table (`zc8.gone.{org}`);
- after **30 days** all of its lake data is deleted;
- its InfluxDB data expires with the 90-day window;
- backups expire on their own schedule.

## Reading the lake

### The API (`apps/api/src/lake/`)

The API runs an in-process DuckDB with `iceberg` and `httpfs`. The extensions are installed into the image at build time, so pods need no internet. Memory is capped at 1 GB and threads at 2 per replica (`LAKE_DUCKDB_MEMORY`, `LAKE_DUCKDB_THREADS`). It reads through the catalog with a **read-only** storage key.

**Settings:**
- `lake.catalogUrl`, `lake.warehouse`;
- `lake.s3Endpoint`, `lake.s3Region`, `lake.s3UseSsl`, `lake.s3KeyId`, `lake.s3Secret`;
- `lake.influxDays` (default 90).

**History older than the InfluxDB window comes from the lake automatically.** The cutoff never passes the lake
writer's last commit (checked once a minute), and a day the lake can't serve is read from InfluxDB (D95).
- `queryBuckets` (aggregates) and the raw timeseries reads send whole days before `now - lake.influxDays` to the lake.
- The answers keep the same columns, filters and results. This was checked against InfluxDB on the same range: same buckets, same points.

**Exports** (Devices › Query's CSV, JSON and Parquet downloads, `GET /api/timeseries/v0.4/.../export`) follow the same rule. Each day before the window is written by DuckDB from the lake, with exactly the InfluxDB table's columns and order, so a download spanning both stays aligned. Checked: same rows as InfluxDB for the same device and day. Query's **Open in Data analysis** opens the same selection as SQL.

**Host development:** an API run by `pnpm dev` on the host reaches the lake on localhost. `apps/api/.env` sets `LAKE_CATALOG_URL=http://localhost:8182/catalog` and `LAKE_S3_ENDPOINT=localhost:3900` (Garage publishes 3900 on 127.0.0.1); these override the settings (environment first), and the API container sets the service names instead. Start the stack with `DEV_PROFILES="lake" pnpm dev`.

### SQL (D90)

The SQL endpoints:
- `POST /api/orgs/:org/lake/sql` (Data analysis app);
- `POST /api/v1/lake/sql` (API key with the `lake` scope).

**Isolation:** each query runs on its own connection, where the views are already filtered to the caller's org: `readings`, `devices`, `installations`, `assets`, `teams`, `organizations`, `device_models`, `sensor_types`. DuckDB's own parser checks the **wrapped** statement (`json_serialize_sql`). It must be one SELECT that names only those views or its own CTEs, with:
- no catalog or schema prefixes;
- no table functions (`read_parquet`, `glob`, `query`…);
- no settings or system functions.

`test/lake-sql.test.ts` covers the escape attempts.

**Limits:**
- 60 s per query;
- JSON answers stop at 10,000 rows;
- `format: csv | parquet` returns up to 5,000,000 rows as a file, streamed from disk.

**Metering:** DuckDB's profile reports the bytes each query scans (D91).

**Direct access from your own DuckDB or Spark** goes through the catalog, but needs storage credentials. Garage has no STS, so Lakekeeper can't vend temporary keys. Ceph RGW can. Until then, use the SQL endpoint or the data exports.

## Data exports (D91, first connector)

Integrations › Data exports (`transport.lake_exports`, the writer runs them):
- every finished UTC day becomes one Parquet file at `s3://{bucket}/{prefix}/date=YYYY-MM-DD/readings.parquet`;
- it goes to the org's own S3-compatible bucket (AWS S3, Google Cloud Storage interoperability, MinIO, Ceph, Garage);
- up to 31 days per export per run, so a new export catches up gradually;
- the secret key is encrypted (`SECRETS_KEY`);
- bytes sent count as `lake.download_bytes`.

## Running it

**Local** (`infra/docker`): run `docker compose --profile lake up -d`. That starts `lake-postgres`, `lakekeeper-migrate`, `lakekeeper` (host port 8182), `lake-init` (bootstrap and warehouse on Garage's `lake` bucket) and `lake`. The Garage init creates two keys from local-dev fixtures: the writer's (read and write) and the API's (read-only). Then put the read key in Administration › Settings › Data lake.

**One machine** (`deploy/node`): use profile `lake`, with the same services plus a single-node Garage. Set these in `.env` (never printed, never committed):

| Variable | Value |
| --- | --- |
| `LAKE_GARAGE_RPC_SECRET` | `openssl rand -hex 32` |
| `LAKE_S3_KEY_ID`, `LAKE_S3_READ_KEY_ID` | `GK` + `openssl rand -hex 12` |
| `LAKE_S3_SECRET`, `LAKE_S3_READ_SECRET` | `openssl rand -hex 32` |
| `LAKEKEEPER_ENCRYPTION_KEY` | `openssl rand -hex 32` |
| `LAKE_PG_PASSWORD` | a password |

**Kubernetes** (Helm `lake.enabled: true`, `templates/lake.yaml`): Lakekeeper, the `zc8-lake-init` Job (a post-install/upgrade hook) and the writer. Create the Secrets first:
- `zc8-lake`: `LAKEKEEPER__PG_DATABASE_URL_READ`, `LAKEKEEPER__PG_DATABASE_URL_WRITE`, `LAKEKEEPER__PG_ENCRYPTION_KEY`;
- `zc8-lake-s3`: `LAKE_S3_KEY_ID`, `LAKE_S3_SECRET`.

The bucket is a Rook-Ceph `ObjectBucketClaim`, or any S3 bucket.

**Backfill an existing InfluxDB once.** It's read-only on the source and copies one day per query, splitting a day InfluxDB refuses into halves down to 15 minutes. Re-running it resumes after the last day done (`zc8.backfill.{org}`).

```sh
INFLUX_TOKEN=... docker compose --profile lake run --rm -e INFLUX_TOKEN lake backfill \
  --org <org uuid> --from 2026-01-22 --influx-url https://<influxdb> --database iot_sensors
```

**After the backfill, turn on the 90-day window** on each InfluxDB database. The API already reads older days from the lake:

```sh
influxdb3 update database --database iot_sensors --retention-period 90d
```

**One-off commands:** `lake maintain [--dry-run]`, `lake context`, `lake export`.

## Sizes

**Measured 2026-12-08** on one org's production history:
- 2026-01-22 to 2026-12-07 is 15.9 million readings;
- that's **58 MiB in the lake** (about 4 bytes per reading after compaction);
- a typical day is about 31,000 readings and 150 kB.

At that rate a year of one campus is well under 1 GB.
Test benches and vehicles (hundreds of Hz) are the ones that need dedicated storage.

## InfluxDB or lake: size, period, speed

**Measured 2026-12-09.** The same history, and the same queries, on production InfluxDB 3 Core (over the network) and
on the local lake (DuckDB in the API, warm). Timings are the median of 2–3 runs.

| | InfluxDB 3 Core | Lake |
| --- | --- | --- |
| Size | 503 MB, 65,338 files, 16.2 M readings | 63 MiB, 1,009 files, 15.9 M readings (about 8× smaller) |
| 1 device, 1 day, raw | 0.06 s | 0.03 s |
| All sensors, 1 day, hourly | 0.07 s | 0.02 s |
| 30 days, hourly | **refused** (Core's 432-file limit) | 0.02 s |
| 11 months, daily | **refused** | 0.4–0.7 s |
| Newest minutes | yes | up to 10 min behind (commit interval) |
| First query after start | -- | about 1.4 s (catalog and metadata) |

What follows from it:
- **InfluxDB is for now:** the last minutes (the lake lags up to 10 min), live charts and short windows. Core can't
  answer long ranges in one query at all, which is why history reads already go by day.
- **The lake is for history:** from about a day old it is as fast as InfluxDB or faster, about 8× smaller, and
  answers long ranges in one query.
- **So InfluxDB's period can be short (D95).** `lake.influxDays` decides where reads switch; each InfluxDB database's
  retention must be **longer** than it, or the days in between read empty. Decided: `lake.influxDays` **3**, InfluxDB
  retention **7 days** for every class at the SaaS (a stopped lake writer doesn't need more: DATA keeps 72 h and it
  catches up); **30 days** at a site, where InfluxDB is also the long buffer. The 365-day InfluxDB databases (D79)
  are then redundant. Production stays as it is until its backfill is checked (D89).
- Why not JetStream for the recent part: DATA (72 h) is a log. It can replay one device from a time, but it
  can't group or aggregate many devices ("40 meters, 5-minute averages, last 6 h"); the API would decode and sum
  every message itself, per chart. KV `LAST` (last value) and `rt.*` (live) already come from NATS.
- The local lake read from Garage on the same machine; on object storage across the network (Rook-Ceph, a cloud
  bucket), add latency per file. Daily compaction keeps that to a few files per day.
