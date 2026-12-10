---
title: "InfluxDB: storage, writes and reads"
description: How zc8 writes readings to InfluxDB 3 and reads them back today, how that wires into Administration › Integrations, the InfluxDB 3 integration (built), and the plan (D79) for an instance per kind of data with a home per organization, team and class.
---

zc8 keeps every time series (sensor readings) in **InfluxDB 3**, and everything else in PostgreSQL. This page
has three parts:

1. **As built:** how readings are written, how the API reads them back, and where each setting lives in Administration › Integrations.
2. **What InfluxDB 3 Core allows:** the limits that drive the design.
3. **The plan (D79):** an InfluxDB instance per kind of data, where each organization's and team's data lives, and how every reading finds its database, both when it is written and when it is read. Step 1, the InfluxDB 3 integration, is built (3.2).

## 1. As built

### Writing

```
device ─▶ adapter ─▶ JetStream INGEST ─▶ parser (decode once) ─▶ JetStream DATA  data.{org}.{team}.{vis}.{device}
                                                                    │
                       services/output/data-influxdb3 ◀─────────────┘
                       one adapter per active output.influxdb3 service row
                       (own NATS identity zs1_, own consumers, own InfluxDB client)
                                │  for each record: does a source of a profile routing here match?
                                ▼
                       that service's host / database / measurement
```

- **One decoded message** (`DecodedPayload`: org, team, device, visibility, backfill flag, timestamp, records) holds one record per `sensor_type`.
- **An output service** (`transport.services`, type `output.influxdb3`) has its own config row (`service_output_influxdb3_config`):
  - host, port, TLS, token (encrypted);
  - database and measurement (default `sensor_data`);
  - batching: batch size, flush interval, retries, workers;
  - an optional `read_token`.
- **The service receives** the union of the **sources** of every active **integration profile** that routes through it (D1). A source is:
  - the whole organization, a team, a device group or a device;
  - optionally limited to some sensor types;
  - possibly another organization's public data.

  `packages/go-integration` compiles these sources into rules and one JetStream consumer per source
  organization. The NATS server itself checks each consumer's filter, so a service can never read another
  tenant's private data.
- **Each record is tested on its own** (`Routes.Match(org, team, device, visibility, sensor_type)`). One device can therefore feed several services, even split by sensor type.
- **Every point has the same shape:**
  - tags `sensor_type`, `device_model`, `device_id`, `org`, `team`, plus `provider`, `dev_eui`, `sensor_id` and `asset_id` when present;
  - exactly one of the fields `value_float`, `value_int` or `value_bool`.
- **Failures:** a failed batch is nak'ed and retried; nothing is dropped.
- **Backfill** (SD-card uploads) flows through the same path.

**Nothing writes outside this path** (D85 deleted the direct MQTT writer and the ZC2X CAN writer). Race Analysis and the test benches' CAN role still read the database `zc2x`, table `telemetry`, which has no writer until vehicle telemetry moves onto this pipeline.

### Reading

Every app reads stored history inside the API (never an HTTP self-call):

| Reader | Used by |
| --- | --- |
| `src/data/series.ts` (`querySeries`), `src/data/aggregates.ts` (`queryBuckets`) | Charts, Live, Devices › Query, Alerts' query rules, Reports, Energy/Water, Smart Buildings |
| `src/routes/timeseries.ts` | The timeseries API and exports (CSV, JSON, Parquet) |
| `src/routes/api-v1.ts` | Organization API keys (`/api/v1`: latest, history buckets) |
| `src/rollups/job.ts` | Daily rollups into PostgreSQL `rollups.device_days` (D46): closed days are never re-read from InfluxDB |
| `src/routes/race.ts`, `src/testbench/series.ts` | CAN telemetry (`zc2x.telemetry`, database from `RACE_INFLUX_DATABASE`) |

The API decides **where** to read in `src/transport/influx-read.ts`:

1. **Read routing (D38).** If an active `output.influxdb3` service with a **read token** receives the device through a profile source, the device is read there. When several match, the most specific source wins (device › device group › team › organization), then the oldest service.
2. **Otherwise** the organization's oldest active **`input.influxdb3`** service.
3. **Otherwise** the install's default (`infra.json`, or `INFLUXDB_HOST`/`INFLUXDB_TOKEN` on a one-machine install).

Every query on a shared database is forced to `"org" = <org>`, except for the legacy data org, whose history
predates the tag.

### Where it lives in Administration › Integrations

| Group | What you set there |
| --- | --- |
| **InfluxDB 3** | The InfluxDB 3 servers themselves: test, list, create and delete databases (3.2). |
| **New service** | Create an `output.influxdb3` service (write) or an `input.influxdb3` service (the organization's default read). |
| **Services** | Each service's configuration (host, database, measurement, token, read token, batching), active on/off, and rotating its NATS identity. |
| **Integration profiles** | Which data goes to which services: the sources, with optional sensor types, and the services attached. |

### Gaps in what is built

1. **Reading can disagree with writing.**
   - Read routing works per *device*, but writing works per *record*. A device split across two databases by sensor type is read from only one of them.
   - Reads always use table `sensor_data`, even when a service writes another measurement.
2. **"Where is this device's history?" is inferred, not stated.** It depends on which profiles exist, which services have a read token, and their age. Adding a webhook-only profile is harmless, but adding a second InfluxDB service with a read token silently moves where a device is read from.
3. **No notion of kind of data.** A campus temperature sensor and a 100 Hz engine channel are routed by the same rules. Retention and host therefore can't follow the kind of data unless every device is listed by hand.
4. **Moving data breaks history.** If a team's devices move to another InfluxDB, reads switch at once and the old history disappears from the apps.
5. **InfluxDB instances weren't known to zc8.** *Solved by steps 1 and 3:* servers are registered, their databases created with the right retention, and services link to them instead of repeating host and token.
6. **CAN telemetry is a separate world:** a fixed database read from an environment variable, outside profiles and read routing.

## 2. What InfluxDB 3 Core allows

zc8 pins InfluxDB 3 Core (see [Versions](/docs/reference/versions/)). Checked on 3.10.3:

| Limit (Core) | Value | Consequence |
| --- | --- | --- |
| **Databases per instance** | 5 (the built-in `_internal` doesn't count; a deleted database stops counting at once) | Databases are spent on **kinds of data and their retention**, not on tenants. |
| **Tables, all databases** | 2,000 | One measurement per kind of data (`sensor_data`), never one per device or sensor. |
| **Columns per table** | 500 | Fixed tag set, values in three typed fields. Fine. |
| **Retention** | Per **database**, set only when it's created (Core has no command to change it); expired data is deleted every 30 min | Different retention means a different database. |
| **Deleting a database** | Soft delete; the server purges it after 72 h; the name can be reused at once | zc8 asks for the name to be typed and refuses while an active service writes there. |
| **Tokens** | Admin tokens only | Whoever holds one controls every database of that instance. |

With Core, an organization's isolation inside a **shared** instance is zc8's `org` tag and filter. An organization
that must hold its own credentials (an automotive manufacturer, for example) gets its **own instance**.

## 3. The plan (D79)

The idea is to separate two questions that profiles answer together today:

- **Home: where does this data live?** Exactly one answer per organization, team and kind of data. It is written there and read from there.
- **Copies: who else gets it?** Profiles keep doing this: webhooks, MQTT, a partner's InfluxDB, an archive.

### 3.1 Kinds of data (data classes)

A **data class** is the **kind of data** a reading belongs to: it decides which InfluxDB instance and databases
the reading goes to, and so its retention. Customers differ by workload (some run many engine test benches,
others vehicles, chargers or only IoT), so each class gets **its own InfluxDB instance by default**, with two
databases: **main** (decoded readings) and **audit** (raw frames).

| Class | Typical data | Rate | Main | Audit | Archive (later) |
| --- | --- | --- | --- | --- | --- |
| `iot` | **Campus sensors:** meters, comfort, water, soil | Minutes | `iot`, 365 days | `audit_iot`, 90 days | – |
| `ev` | **xEV chargers' meter readings** (sessions and billing live in PostgreSQL) | 30–60 s | `ev`, 365 days | `audit_ev`, 90 days | – |
| `vehicle` | **CAN telemetry** of racing and research vehicles | 10–1000 Hz | `vehicle`, 90 days | `audit_vehicle`, 90 days | `archive_vehicle`, downsampled |
| `testbench` | **Engine test bench channels** (similar volume to vehicles) | 1–100 Hz | `testbench`, 90 days | `audit_testbench`, 90 days | `archive_testbench`, downsampled |
| `manufacturing` | **Production and assembly lines:** stations, cycle times, torque, counts | ~1 Hz per station | `manufacturing`, 365 days (default; chosen per server) | `audit_manufacturing`, 90 days | per shift or day (later) |
| `weblab` | **WebLab rigs' ESP32s**; the instance can run on an edge device | 1–10 Hz | `weblab`, 90 days | `audit_weblab`, 90 days | – |

These are **defaults**, in one place (`DATA_CLASSES` in `@zc8/types`): the retention really belongs to each database, and the form that creates a class's databases on a server lets you change it for that server. Custom classes per organization can come later. Main + audit uses 2 of Core's 5
databases, leaving room for an archive and for moves.

- **Several classes may share one instance** on small installs: `iot` + `audit_iot` + `ev` + `audit_ev` fit in one Core instance. So the model maps a class to an instance + databases; it never assumes class = instance.
- **A class can have several instances.** When the bench instance fills up, add `testbench-2` and move some organizations there (routes, 3.3). A manufacturer that needs total isolation gets its **own instance on its own host** (an organization-level instance, below).
- **Runs worth keeping** (a bench run, a race session) can later be exported at full resolution as Parquet to object storage ("Keep this run"), since the raw database keeps 90 days.

**How a record gets its class.** The parser decides once, from the registry it already loads, and stamps the
class on each record (`SensorRecord.data_class`). Nothing downstream recomputes it. The first rule that applies
wins:

1. **The device's override**, for an exception: an EM300 bolted to an experimental rig becomes `testbench`.
2. **The model's override for one sensor type**, for a model that mixes kinds: a bench PC's ambient temperature stays `iot`, its 100 Hz channels are `testbench`.
3. **The model's class** in the catalog: the OBU model is `vehicle`, the bench PC is `testbench`, EM300 is `iot`.
4. **`iot`.**

Every new model is therefore classified once, in the catalog, by whoever adds it. Devices inherit the class.

### 3.2 InfluxDB 3 instances (step 1: built)

**Integrations › InfluxDB 3** (organizations) and **Platform › InfluxDB 3** (platform admins) register InfluxDB 3
Core servers by name, address and admin token. The address is any host the API can reach: another VM, a
Kubernetes service, or this machine (in Docker Compose, `http://influxdb3-core:8181`). zc8 checks the address
and token before saving (`/ping` + the database list). The token is stored encrypted and never returned.

| Who | Instances | What they can do |
| --- | --- | --- |
| **Platform admins** | Platform (shared) instances | **Everything:** create, delete, set class and role, and assign a database to an organization. They also see organizations' own instances, read-only. |
| **Organization owners/admins** | Their organization's own instances | **Everything** on them. |
| | Platform instances | **Read-only:** only the databases assigned to the organization, never the address or the token. |

What zc8 can do on an instance:
- **Test the connection**, and record when it was checked and the result. SRE shows an organization's unreachable servers.
- **List databases** with retention, tables, class, role and assigned organization.
- **Create a class's layout** in one click: `{class}` + `audit_{class}` with the class's retention. It is safe to repeat; an existing database is left as it is.
- **Create any other database**, with its retention (`90d`, `12h`, `2w`, or empty to keep forever).
- **Delete a database:** the name must be typed. zc8 refuses while an active InfluxDB service (Integrations › Services) writes to or reads from it.
- **"Let zc8 create and delete databases"** can be switched off per instance. zc8 then only lists: use this for a server zc8 must never change, such as production.

Where it is built:
- **API:** `apps/api/src/routes/influx.ts` and the client `src/influx/client.ts`.
- **Tables:** `transport.influx_instances` and `transport.influx_databases`. Both are owner-only: the tenant role can't read the tokens.
- **Web:** `apps/web/src/features/admin/InfluxAdmin.tsx`.
- **Flavors:** only Core so far. The model has a `flavor` field so InfluxDB 3 Enterprise and Cloud can be added later; they add database-scoped tokens and changeable retention, and the cloud ones need Flight SQL for reads.

### 3.3 Storage targets and storage routes

- **A storage target** is an `output.influxdb3` service as today, now pointing at an instance plus a database. Its retention is recorded, and created by zc8 when the instance is a platform one.
- **A storage route** is a new table, `transport.storage_routes`:

  ```
  (organization_id, team_id | null, data_class, service_id, valid_from, created_by)
  ```

  - Exactly one **current** route per (organization, team, class). Resolution goes team › organization › the platform's default target for that class.
  - **A route is the home:** the target's adapter writes that data, and the API reads it from there.
  - **Routes are never edited in place.** Moving data means a new row with a new `valid_from`.
- **Profiles stay** for copies. A profile can still send a team's `vehicle` data to a partner's InfluxDB or a webhook; that never changes where zc8 reads.
- **The `read_token` heuristic of D38 retires:** the home is stated, not inferred. The service's own token is used for reading.

### 3.4 Writing with routes

Each `data-influxdb3` adapter receives two kinds of rules:
- **home rules:** the storage routes that point at its service;
- **copy rules:** profile sources, as today.

A record is written when either kind matches. Home rules match (org, device's team, data class) on the record,
team overrides first.

The adapter's NATS identity and JetStream consumers are computed from both kinds, so the tenant boundary stays
on the NATS server. A route can only point at a service of the same organization, or at a platform target
offered to it. The DATA subjects don't change.

### 3.5 Reading with routes

`influx-read.ts` gets one resolver: `homeOf(org, team, class, from, to)`.
- It returns one or more (target, time window) pairs. There is more than one when a route changed inside the window.
- Every reader groups its (device, sensor_type) series by home, queries each home for its own time window, and merges the results.
- Every query on a shared database keeps the forced `org` filter.

| Gap | What fixes it |
| --- | --- |
| **1** | The class is per record, so the same record goes to the same place for writing and reading. The measurement comes from the target. |
| **2** | The home is explicit. |
| **4** | The window split keeps old history readable after a move. |
| **6** | Race and the test benches' CAN role read class `vehicle` through the same resolver. `RACE_INFLUX_DATABASE` retires once the CAN writer joins the pipeline. |

Long ranges keep using rollups:
- PostgreSQL daily rollups (D46) cover closed days for every class. A `vehicle` database that expires raw data after 90 days still has its daily summaries.
- Hourly downsampling into a long-retention database (InfluxDB 3's processing engine, or an API job) is a later step, only for classes that need it.

### 3.6 Administration › Integrations: "Data storage"

A new accordion group, **Data storage**, between Network servers and TV agents:
- **A matrix:** one row per data class; columns are **Organization** and then each team with an override.
- **Each cell** shows the target (instance › database), its retention and its health.
- **Change target** asks for the new target and when it starts (now by default). It writes a new route row and says what happens to the old data: still readable there until its retention ends; copying it over is a separate, explicit action.
- **Per team:** "Use the organization's" removes a team's override.

Who changes routes: organization owners/admins for the organization, and team leads for their own team's
override if the organization allows it (like groups, D58).

The **Services** group keeps the raw service rows. **Integration profiles** keep the copies.

### 3.7 Example layout

| Instance | Databases (retention) | Used by |
| --- | --- | --- |
| **iot** (platform) | `iot` (365 d), `audit_iot` (90 d), `ev` (365 d), `audit_ev` (90 d) | IMT and FSAE Live `iot` and `ev` (shared, `org` tag); a small install can stack both classes like this |
| **vehicle** (platform) | `vehicle` (90 d), `audit_vehicle` (90 d), `archive_vehicle` | IMT › Racing Team `vehicle` |
| **testbench** (platform) | `testbench` (90 d), `audit_testbench` (90 d), `archive_testbench` | IMT › DMV `testbench` |
| **testbench at a manufacturer** (their own host) | `testbench`, `audit_testbench` | The manufacturer's organization: total isolation |
| **manufacturing** (a plant's own host) | `manufacturing` (the plant's choice), `audit_manufacturing` (90 d) | A manufacturer's lines |
| **weblab** (edge device) | `weblab` (90 d), `audit_weblab` (90 d) | IMT WebLab |

A new lab team inherits `iot` and needs nothing. When Racing Team needs a bigger server, it gets a new route to a
`vehicle-2` instance starting tomorrow. Charts keep showing the old laps from the first instance until they
expire, and the new ones come from `vehicle-2`.

**Capacity rule of thumb:** one class per instance by default (2–3 of its 5 databases). Add an instance when the
write rate, the disk or a customer's isolation calls for it.

### 3.8 Rollout

1. **The InfluxDB 3 integration** (3.2): instances and databases, at platform and organization level. *Built 2026-12-04; tested on the local `influxdb3-core:8181` only.*
2. **Catalog classes:**
   - `data_class` on device models, model sensor types and devices;
   - the parser stamps `SensorRecord.data_class`;
   - existing models are classified (OBU → `vehicle`, bench PC → `testbench`, chargers → `ev`, WebLab ESP32 → `weblab`, line stations → `manufacturing`, the rest `iot`).
   - Nothing routes on it yet.
   *Built 2026-12-04:* `data_class` on `public.device_models`, `device_model_sensors` and `devices` (registry/0019); Platform › Catalog sets a model's class and a sensor type's override, Devices › Provisioning a device's; `pgdir.DeviceProfile.ClassOf` decides, the parser stamps `SensorRecord.data_class` on every record (also in KV `LAST`). Classified so far: ABB chargers → `ev`, WebLab ESP32 models → `weblab`, Beckhoff TwinCAT (bench PC) → `testbench`; the rest `iot`.
3. **Output services pick "instance › database"** instead of retyping host and token. *Built 2026-12-04:* input/output InfluxDB services have an optional `instance_id` (transport/0004); the form offers "InfluxDB server › database" (or a typed address, as before). The API copies the server's address and encrypted token into the service's own columns, so the Go adapters are unchanged; changing a server's address or token updates every linked service and restarts its adapter; a server with linked services can't be removed. An organization links its own servers, or a platform database assigned to it, never another database of a shared server (`src/influx/link.ts`).
4. **Storage routes, in shadow:** routes equal to today's behavior (each organization's current default service as its `iot` home). The readers log any disagreement between `homeOf` and the current resolver. *Built 2026-12-04:* `transport.storage_routes` (transport/0005; append-only; `service_id` null = the install default, read-only: the org's input service, else infra.json / `INFLUXDB_HOST`), `src/influx/homes.ts` (`homeOf` splits a range at every move, team routes win from their own date), `/api/orgs/:org/storage` (org admins: everything, may back-date; team leads: their own team from now on, unless the org turns it off), **Integrations › Data storage** (classes × organization/teams, Change, history). `scripts/seed-storage-routes.ts` set the baseline (every class of every org = install default, since 1970). Shadow: every read-routing lookup also asks the routes and counts `zc8_storage_shadow_total{outcome=match|mismatch|unrouted}`, logging `[storage-shadow]` once an hour per device and difference. Team leads have the API, but no screen yet (Integrations is for admins).
5. **Reads switch to `homeOf`**, with window splitting. The `read_token` routing retires.
6. **Writes:** adapters take home rules. Profiles that only expressed a home are removed, and the copies stay.
7. **The audit writer** (raw frames from INGEST into `audit_{class}`), the **archive downsampler**, and **"Keep this run"**.
8. **The Data storage matrix** in Integrations.
9. **CAN telemetry joins** class `vehicle`: the D5-style parallel run of the CAN writer, then `RACE_INFLUX_DATABASE` retires.

Each step is shippable on its own and reversible, because the old resolver stays until step 5 has run clean.
The production InfluxDB is never changed by these tests; if it is registered in zc8, it is with
"Let zc8 create and delete databases" switched off.

### 3.9 Decided, and still open

Decided (2026-12-04):
- **Classes:** `iot`, `ev`, `vehicle`, `testbench`, `manufacturing` and `weblab`, one instance each by default, each with a main and an `audit_` database. Engine test benches (a testing service) and manufacturing lines (production) are separate apps and classes (D80).
- **Retention defaults:** `iot`, `ev` and `manufacturing` 365 days; `vehicle`, `testbench` and `weblab` 90 days; every audit database 90 days. Each server may choose its own when the databases are created.
- **Team leads** may point their own team's data at another server (organization admins can lock this).
- **The agent** on an InfluxDB host is named `influxzc-agent`.
- **Who manages:** platform instances by platform admins only; an organization's own instances by its owners/admins.
- **Flavors:** InfluxDB 3 Core only for now, with Enterprise and Cloud kept possible.

Still open:
1. **Moving data:** when a route changes, should zc8 offer to copy the old data to the new home, or only keep reading it where it is?
2. **Archive:** proposed as Parquet files in object storage, made per test run and race session (full resolution) and nightly before data expires, downloadable from Reports › Archives, kept 2 years by default. To confirm.
