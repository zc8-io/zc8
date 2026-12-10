# CLAUDE.md — zc8

Instructions for AI coding assistants working in this repository.

## Project

Monorepo of zc8: Go services on NATS JetStream (below), `apps/api` (Bun + Elysia + Drizzle/Postgres),
`apps/web` (Vite + React + TanStack Router), `apps/docs` (Astro). Every reading takes one path (D85):
an input adapter publishes the raw frame to `ingest.{org}.{device}`, `services/parser` decodes it once
with `packages/go-parse` and publishes `DATA`, and the outputs write it (InfluxDB 3 Core `sensor_data`, webhooks, MQTT).

## Decode chain (`packages/go-parse`)

```
ingest frame (provider + payload) -> services/parser
           -> chirpstack/everynet.Parse (LoRaWAN providers) -> LNSFrame
           -> registry.DecodeLNS(model, submodel, payload, ...)
               -> lookupKeys: ["MODEL_SUBMODEL", "MODEL"]
               -> lnsParsers["MODEL_SUBMODEL"] -> vendor.Decode()
                   -> binaryDecoders["MODEL_SUBMODEL"] -> decode<X>()
                       -> []SensorDataRecord -> DATA data.{org}.{team}.{vis}.{device}
```

## File layout — one file per device codec

```
packages/go-parse/devices/
  khomp/   khomp.go  dtl200.go  nit21li_emw104.go
  kron/    kron.go   ks3000_lora.go  ks3000_wifi.go
  milesight/  milesight.go  em300_di.go  em500_swl.go  ws101.go
  imt/     imt.go (the tag parser, exported as imt.Parse)  lnv3_sm3dl.go  lnv3_svc.go
  aspect/  aspect.go  node_am19.go   (Aspect Midia: IMT's frames, its own field meanings; DHT11 0/0 = no answer, skipped)
  registry/   registry.go
```

## Routing key table (always uppercase)

| File                | Vendor map key     | Registry key       | device_model (registry API)                  |
| ------------------- | ------------------ | ------------------ | -------------------------------------------- |
| `dtl200.go`         | `"DTL"`            | `"DTL"`            | `deviceModel=DTL`                            |
| `nit21li_emw104.go` | `"NIT21LI_EMW104"` | `"NIT21LI_EMW104"` | `deviceModel=NIT21LI, deviceSubmodel=EMW104` |
| `ks3000_lora.go`    | `"KS3000_LORA"`    | `"KS3000_LORA"`    | `deviceModel=KS3000, deviceSubmodel=LORA`    |
| `ks3000_wifi.go`    | `"KS3000_WIFI"`    | `"KS3000_WIFI"`    | `deviceModel=KS3000, deviceSubmodel=WIFI`    |
| `em300_di.go`       | `"EM300_DI"`       | `"EM300_DI"`       | `deviceModel=EM300, deviceSubmodel=DI`       |
| `em500_swl.go`      | `"EM500_SWL"`      | `"EM500_SWL"`      | `deviceModel=EM500, deviceSubmodel=SWL`      |
| `ws101.go`          | `"WS101"`          | `"WS101"`          | `deviceModel=WS101`                          |
| `am103.go`          | `"AM103"`          | `"AM103"`          | `deviceModel=AM103`                          |
| `am308.go`          | `"AM308"`          | `"AM308"`          | `deviceModel=AM308`                          |
| `vs121.go`          | `"VS121"`          | `"VS121"`          | `deviceModel=VS121`                          |
| `vs135.go`          | `"VS135"`          | `"VS135"`          | `deviceModel=VS135`                          |
| `aspect/node_am19.go` | `"NODE_AM19"`    | `"NODE_AM19"`      | `deviceModel=NODE_AM19` (IMT's wire format via `imt.Parse`) |

## InfluxDB3 tag schema

`sensor_data` tags: `sensor_type`, `device_model`, `device_id`, `provider`, `dev_eui`\*

`device_model` = lowercase merged model+submodel (e.g. `em300_di`, `nit21li_emw104`).
Merge happens when the record is built — decoders use `const dm = "em300"` (base model only).
`dev_eui` written only for LoRaWAN providers.

## Conventions

- `sensor_type` values: always from `record.ST` (the `SensorTypes` singleton) — never bare strings
- `const dm` in decoder files = lowercase base model name (e.g. `"em300"`, `"nit21li"`)
- One file = one decoder function. No internal submodel dispatch maps inside decoder files.
- Decoder signature (LNS binary): `decode<X>(entries []TLV, deviceID, provider string, ts time.Time) []record.SensorDataRecord`
- Public API: `Decode<X>(payload []byte, deviceID, provider string, ts time.Time) []record.SensorDataRecord`
- Do not create placeholder files for unimplemented devices
- Registry `lookupKeys()` tries `MODEL_SUBMODEL` first, then falls back to `MODEL` — no need to register both

## Adding a new device

1. `go-parse/devices/<vendor>/<model>_<submodel>.go` — implement `decode<X>` and `Decode<X>`
2. Add `"MODEL_SUBMODEL": decode<X>` to vendor map in `<vendor>.go`
3. Add `"MODEL_SUBMODEL": ...vendor.Decode...` to `lnsParsers` in `registry/registry.go`
4. Add the model to the platform catalog (/admin › Catalog: vendor, model code = the routing key, its sensor types), then create devices of it in Devices

## Build

```sh
go build ./...
go vet ./...
go test ./...
```

# NATS (zc8 production design)

Built phase-by-phase per `apps/docs/src/content/docs/engineering/nats-design.md`; every deviation from that spec, and every gap
found building it, is logged in `apps/docs/src/content/docs/engineering/nats-changes.md` with what/why/where — read that file
before touching anything NATS-related, it's the record of what's real vs. stubbed.

## Data flow

```
ESP32/NATS devices ──plain publish (no wait)────┐
MQTT/HTTP/gRPC adapters ──publish + ack──────────┤
SD-card upload service ──publish + ack───────────┤  (backfill, throttled, Zc8-Backfill header)
zctv-agent (video gateways) ─NATS/HTTPS─▶ apps/api ┤  (camera reachable/events, provider "video", D71/D74)
                                                  ▼
                   JetStream INGEST   ingest.{org}.{device}   (48h, R3)
                                                  │ durable pull consumer "parser" (shared by all replicas)
                                                  ▼
                          services/parser  ── decode once (packages/go-parse) ──┐
                                                                                 ├─▶ JetStream DATA   data.{org}.{team}.{vis}.{device}
                                                                                 ├─▶ core rt.{org}.{team}.{vis}.{device}   (live; skipped on backfill)
                                                                                 ├─▶ core pub.{dashboard}.{widget}         (public dashboards' series widgets; skipped on backfill)
                                                                                 ├─▶ KV LAST {org}.{device}  (only if newer)
                                                                                 ├─▶ KV GAPS {org}.{device}  (missing seq ranges, CAS-updated)
                                                                                 └─▶ core evt.{org}.{device}.online|offline
DATA ──▶ services/output/data-influxdb3 ──▶ one adapter per output.influxdb3 row in apps/api's transport tables
         (consumer out-influxdb3-{service}, filtered by its integration-profile sources) ──▶ that service's
         InfluxDB/database, sensor_data tag schema above + org/team tags (apps/docs/src/content/docs/engineering/decisions.md D1/D2)

apps/api (test creds only, no real endpoint) ──▶ JetStream COMMANDS commands.{org}.{device}
                                                  │ durable pull consumer "dispatcher"
                                                  ▼
                                      services/dispatcher ──Request(cmd.{org}.{device}, 5s)──▶ device
                                                  (no responders/timeout → Nak 30s; retried early on evt…online; TTL-expired commands are deleted by JetStream before dispatcher ever sees them)

Browser (apps/web) ──GET /api/nats/connect──▶ apps/api ──EdDSA JWT + sentinel.creds──▶ wsconnect ──sub rt.*──▶ live charts
```

## Services (Go workspace — `go.work` at repo root)

| Service | Path | NATS user | Role |
| --- | --- | --- | --- |
| `nats-auth` | `services/nats-auth` | `auth-service` | Auth callout (2 replicas, queue group `auth-callout`) |
| `parser` | `services/parser` | `parser` | Durable consumer `parser` on INGEST → decode → DATA/rt/pub/LAST/GAPS/evt |
| `http-adapter` | `services/input/http` | `adapters` | `POST /api/ingest/{org}/{device}` with the device's `zd1_` bearer token, ack after JetStream ack |
| `upload` | `services/input/upload` | `adapters` | `POST /api/ingest/upload` (SD-card backfill), Garage/S3-backed |
| `data-influxdb3` | `services/output/data-influxdb3` | `outputs` (discovery) + one `svc:{service}` identity per adapter (`zs1_` token) | Runs every `output.influxdb3` transport service: own NATS identity, one consumer per source org (server-checked filter, startup canary), worker pool → its InfluxDB |
| `push` | `services/output/push` | `outputs` (discovery) + each service's `svc:{service}` identity | Runs every `output.http-push` (webhooks, HMAC-signed JSON batches) and `output.mqtt` service; failed deliveries nak'ed with backoff (D48) |
| `lake` | `services/output/lake` | `outputs` (consumer `out-lake`) | The data lake writer (D89): every DATA reading into Iceberg `zc8.readings` through Lakekeeper (Parquet by org / retention class / day), context tables hourly, daily maintenance (retention, departed orgs, compaction, expiry), the orgs' daily Parquet exports to their buckets, `backfill` from an InfluxDB. **Exactly one** (Postgres advisory lock); compose/deploy-node profile `lake`, Helm `lake.enabled` |
| `edge` | `services/edge` | — (supervisor) | The whole Go pipeline in one container for a Raspberry Pi / VM (`deploy/node`); `NAME__KEY` env per service (D48) |
| `dispatcher` | `services/dispatcher` | `dispatcher` | Durable consumer `dispatcher` on COMMANDS → device request-reply; outcome → `public.commands` |
| `ocpp` | `services/input/ocpp` | `adapters` | zc8's CSMS for OCPP 1.6J and 2.0.1 EV chargers (`/ocpp/{id}` via the edge; smart-charging limits come from apps/api `src/ev/smart.ts`): status/sessions in schema `ev`, MeterValues -> `ingest.{org}.{device}` (provider `ocpp`), commands from apps/api as NATS requests on `ocpp.cmd.{device}`; `cmd/ocpp-sim` = a charger stand-in (D60) |
| `lns` | `services/input/lns` | — (MQTT + Postgres) | ChirpStack MQTT events for every `lns.servers` row: uplinks → `lns.uplinks` + forward to `device/{devEui}/telemetry`; txack/ack → downlink status (D31; replaced the old ChirpStack bridge) |
| `kiozc-agent` | `tools/kiozc-agent` | kiosk player token (`zk1_...`) | The Kiosk app's player (D74, D75). Runs on each player (Pi, Linux, Mac, Windows): pairing (code + QR, reports its monitors), one Chromium-family kiosk window per screen on its monitor, heartbeat, commands; `kiozc-agent install` registers it per OS (systemd user unit / LaunchAgent / logon task) (D34, D49) |
| `pc-agent` | `tools/pc-agent` | — (HTTPS to apps/api, PC token `zpc1_...`) | Runs on each lab PC (PowerShell / Python): in use (unlocked session) + installed software for Smart Buildings (D42) |
| `zctv-agent` | `services/zctv-agent` | gateway token (`ztv1_...`, `ZCTV_TOKEN`, role `zctv`) | Security cameras (CFTV) agent, sidecar of one video gateway (MediaMTX): config over NATS (HTTPS long-poll fallback), heartbeat, readings, commands status/resync/restart/probe/discover (ONVIF), public hosts -> MediaMTX; is MediaMTX's auth hook (D32, D74; apps/docs/src/content/docs/engineering/media-gateways.md) |
| `zc-agent` | `services/zc-agent` | site key: `zst1_{NKey}_{signed nonce}` (role `site`) | A managed site's supervisor (D84): enrolls with a one-time code, heartbeat, relays the site's DATA stream to the SaaS, commands, applies signed releases via `docker compose` with rollback; `deploy/node` profile `site` |
| `zc-release` | `tools/zc-release` | — | Signs site/agent releases (Ed25519; `packages/go-update`); the key stays offline, its public key is `sites.releaseKeys` + each agent's `ZC_RELEASE_KEYS` |
| `device-sim` | `tools/device-sim` | device token (`zd1_...`) | ESP32 stand-in / load test; `--drop`, `--upload`, `--reply-commands` |

Shared packages: `packages/go-proto` (JSON envelope structs — no protobuf toolchain in this
repo, see CHANGES.md), `packages/go-infra/nats` (the one shared connect helper every service
above except `nats-auth` uses — `nats-auth` predates it and still inlines its own),
`packages/go-infra/postgres` (identity lookups: device profiles/secrets, memberships, cached 60s),
`packages/go-infra/secrets` (decrypts transport secrets, SECRETS_KEY), `packages/go-integration`
(zc8's WorkerManager ported: transport services → adapters, profile-source routing).

Every Go service/tool here participates in the **same `go.work`** as `go-parse`/`go-config`/
`go-data`/the MQTT pipeline above; `go build`/`go vet`/`go test` work from each module's own
directory without needing third-party deps re-declared in `go.mod` (workspace mode resolves
them), but each Dockerfile writes its **own minimal `go.work`** scoped to just what it needs
(same pattern as `services/parser/Dockerfile`).

## Public docs (D67)

`apps/docs` (Astro + Starlight, React islands) = `{PUBLIC_URL}/docs`, built into the web image, and on its own as the `docs` image that serves zc8.io/docs (D68: zc8.io = website, landing in github.com/zc8-io/website; canonical links -> zc8.io/docs). What each app does for users: `src/content/docs/apps/` (overview + one page per area; update it when an app changes). Public: generic install/operation
guides per environment (local dev = Docker Compose; production = `deploy/node` or Kubernetes), never a real installation's
hosts, IPs, users or secrets: runbooks use `${VARS}` (site values page) and an installation's real values live only in `ops/<site>/site.env`. `cd apps/docs && pnpm dev` (:4321/docs); update `reference/versions`
when a pinned version changes. The guides written for the docs exist in English (`src/content/docs/`) and Brazilian Portuguese
(`src/content/docs/pt-br/`, same file name) -- every page, runbooks and Engineering included: change both (text and command comments translated; code, paths, identifiers never).
**All documentation lives here (D69)**: the old root `docs/` is gone. Decision register = `apps/docs/src/content/docs/engineering/decisions.md`
(add a row per decision), architecture/NATS design/changes next to it. Runbooks use `${VARS}` for an installation's values
(page *Site values and served files*); an installation's real values only in `ops/<site>/site.env` -- never write real IPs/hosts/users into
`apps/docs`. Deployable files live in `apps/docs/public/files/<tool>/` (served at `/docs/files/...`); show one in a page with
```` ```yaml file=kubernetes/postgres/pg-cluster.yaml``` ```` (empty block, filled at build) and point commands at
`"$DOCS/files/..."`. NATS bootstrap scripts (mounted by both Compose files): `infra/nats/reference/`. Dev Postgres: `docker compose --profile postgres` in `infra/docker`.
Migrations must work on an EMPTY database too (a fresh install runs them all): seed rows a later FK needs in the same migration.

How it works (D87): `apps/docs/src/content/docs/how/` (en + pt-br) with block diagrams -- `<BlockDiagram name=... lang=... />`
(`src/components/BlockDiagram.tsx`, content in `src/diagrams/index.ts`, both languages from one structure): update the diagram
when an architecture or integration changes. zc8's version: repo-root `VERSION` (release builds: `ZC8_VERSION`), shown next to
the logo in the web header and the docs header.

## Deploying (D48)

One machine: `deploy/node` (compose, one `.env`). Kubernetes: `deploy/helm/zc8`. Images: `docker buildx bake -f docker-bake.hcl`. `PUBLIC_URL` is the one public address; the edge (`infra/edge/Caddyfile`) serves `/`, `/api`, `/nats` on it. apps/api is stateless: live per-process state goes over the replica bus (`src/lib/bus.ts`, NATS `api.>`), never module memory alone. Migrations: `bun scripts/migrate.ts` (all schemas + RLS). See `deploy/README.md`.
Video gateway (D70/D71, "TV agents" in the UI -- Administration › Agents, D74/D83; settings/logs/remote update D77, SRT on UDP 8890 D78): MediaMTX + zctv-agent + rtmp-ingest, the same three containers in `infra/docker`, `deploy/node`
(profile `media`), `infra/mediamtx/gateway-compose.yaml` and Helm `media.gateways`; `infra/mediamtx/mediamtx.yml` is the source,
its copies (Helm `files/`, docs `public/files/media/`) are checked by `services/zctv-agent` `go test`.

## Local compose

`infra/docker/docker-compose.yaml` runs the full stack: a real 3-node NATS cluster
(`nats-1/2/3`), `nats-bootstrap`/`nats-init` (one-shot, run the
`infra/nats/reference/*.sh` scripts -- the stream/user source of truth, changed only by a logged
decision such as D18, with an in-place migration in the entrypoints for existing volumes), `nats-auth-0/1`, `parser-0/1`,
`http-adapter`, `upload`, `garage`/`garage-init` (S3-compatible storage — not MinIO; see
CHANGES.md), `out-influxdb3`, `dispatcher`.

```sh
pnpm dev          # repo root: stack (+ dev Postgres if none on 5432) -> migrations -> api/web/docs hot reload (scripts/dev.sh)
# or by hand:
cd infra/docker
docker compose up -d --build
```

Opt-in profiles: `postgres`, `media`, `observability`, `tools` (InfluxDB 3 Explorer). `pnpm dev` leaves a running stack
as it is (keeps a scaled API).

`services/nats-auth/grants_test.go` (the Go port of `infra/nats/reference/test_grants.py`, 43
checks) needs `nats-auth-0`/`nats-auth-1` **stopped** first — they share the same queue group
as the test's own spawned processes and would otherwise intercept some of its logins:

```sh
docker compose stop nats-auth-0 nats-auth-1
cd ../../services/nats-auth && go test -run TestGrants ./...
cd ../../infra/docker && docker compose start nats-auth-0 nats-auth-1
```

## Monitoring (D52)

Every Go service: `obs.Serve(name, version)` (+ `obs.WatchNATS(nc)`) from `packages/go-infra/nats/obs` --
`/metrics`, `/healthz`, `/readyz` on `METRICS_ADDR` (`:9464`); apps/api: `GET /metrics` (`src/lib/metrics.ts`).
Labels: bounded values only (service, route template, model, outcome) -- never org/device/user ids.
Local: `docker compose --profile observability up -d` (Prometheus :9090, Grafana :3002); /admin > Platform
health reads `PROMETHEUS_URL`. Alert rules and dashboards: `deploy/helm/zc8/files/` (one source).

## Env vars (every Go service, via `packages/go-infra/nats`)

`NATS_URL`, `NATS_CREDS`, `NATS_CA` (empty locally), `NATS_TLS_FIRST` (`false` locally) — see
`apps/docs/src/content/docs/engineering/nats-design.md` §5. Per-service extras: `PARSER_INSTANCE`/`ADAPTER_INSTANCE`/
`OUTPUT_INSTANCE`/`DISPATCHER_INSTANCE` (replica naming), `DEVICE_PROFILES`/`STUB_IDENTITIES`
(the Postgres-devices-table gap, stubbed as JSON files under `infra/nats-auth-dev/`),
`S3_ENDPOINT`/`S3_ACCESS_KEY`/`S3_SECRET_KEY`/`S3_BUCKET` (upload), `INFLUXDB_HOST`/`TOKEN`/
`DATABASE` (data-influxdb3).

`apps/api`'s browser connect endpoint (`src/routes/nats.ts`): `NATS_BROWSER_SIGNING_KEY`,
`NATS_SENTINEL_CREDS`, `NATS_WS_URL`, `APP_URL` (must equal `services/nats-auth`'s hardcoded
stub issuer `https://app.zc8.test` until that's config-driven — see CHANGES.md).
`apps/web`: `VITE_API_URL` (build-time), read by `src/lib/nats-realtime.ts`.

## Biggest open gaps (full list in `apps/docs/src/content/docs/engineering/nats-changes.md`)

- `nats-auth`, `parser` and `upload` read identities from Postgres (`packages/go-infra/postgres`,
  apps/api's `devices`/`device_credentials`/`auth.member`, cached 60s) whenever `DATABASE_URL` is
  set (compose sets it); the `infra/nats-auth-dev/*.json` stubs are only the no-database fallback
  (and `grants_test.go`'s fixtures). `zp1_` share tokens resolve from `dashboard_shares`.
- `GET /api/devices/{id}/gaps` doesn't exist; `tools/device-sim --upload` re-sends exactly the
  sequences it itself dropped instead of asking an API for them.
- LoRaWAN commands (D33): `apps/api/src/lns/engine.ts` (jobs, one downlink per uplink, verified by
  `lns.uplinks`), codecs in `src/lns/codecs` (Milesight frames pinned by `test/codecs.test.ts`). The
  KS3000 measurement-selection frame is model data from Kron's manual — never guess vendor bytes.
- D86: installations are time ranges in `public.device_installations`, kept by a trigger on `devices.asset_id` (never insert
  into it; install via `PUT /api/registry/v0.1/devices/:id/installation`); every device has an Inventory item made by a trigger
  (`items.code` null = to be labeled). A sensor type's SI unit is defined in `packages/go-parse/record/units.go` (test-enforced),
  regenerate `apps/api/src/registry/sensor-vocabulary.json` with `go run ./packages/go-parse/cmd/vocabulary`; migrate syncs it into
  `sensor_types`; units are never written to InfluxDB.
- D88: one way in -- every device is created by `registerDevice` (`apps/api/src/devices/register.ts`; catalog models only); never
  `insert(devices)` in a route (the site apply is the one exception). Model kind `virtual` = no inventory item.
- D89-D91: the data lake (`apps/docs/src/content/docs/engineering/lake.md` -- read it before touching the lake, retention or
  history reads). History older than `lake.influxDays` (90) is read from the lake by `queryBuckets`/raw timeseries reads
  (`apps/api/src/lake/duck.ts`); SQL over the lake only through `src/lake/sql.ts` (org views + syntax-tree check -- never run
  user SQL any other way); usage metering `src/billing/usage.ts` (`recordUsage`/`usageGate`); browser apps use publishable
  keys (`src/access/dev-tokens.ts`); the SDK is one file, `packages/zc8-sdk/src/index.ts`, copied into
  `packages/create-zc8-app/template/src/zc8.ts` (`node packages/create-zc8-app/scripts/sync-sdk.mjs`). A sensor type's
  `personal` flag (units.go) decides the 1-year retention class. The parser resolves Modbus channels from the registry.
- D93/D94: one tree of where things are. In code, an *asset* (`public.assets`, `asset_id`) is ANY node of it; the UI never
  says "asset". `category` = `place` (Smart Buildings only: `registerPlace`; a *space* = a place people use: room, zone,
  area -- use/capacity/booking; sites, buildings, areas may have `boundary`, a GeoJSON outline), `point` (a measurement
  point: what is measured and where, in a place or equipment; `registerPoint`; meters are installed at points so history
  survives swaps; no item) or `equipment` (a thing you own that doesn't send data: `registerEquipment` -- Inventory,
  Irrigation, Manufacturing, Test benches, registry API; never `insert(assets)` in a route); null = to classify. One box =
  one item: a box that sends data is a device (a LoRaWAN hydrometer, a KS3000: kind from `device_models.equipment_type`),
  never also equipment. Every equipment gets an Inventory item (trigger); `asset_placements` is its history (trigger on
  `parent_asset_id`, who/why via `set_config('zc8.place_by'/'zc8.place_note', ..., true)`); `ancestors` is the cached path.
  Smart Buildings' per-place details: `buildings.place_details`. Inventory `locations` are storage only
  (cabinet/shelf/bin/other, `place_id`). A device's location: `src/places/locate.ts`.
- D95: three stores, three jobs -- JetStream = transport, site buffer, `LAST`/`rt.*`; InfluxDB = the hot window (SaaS 7 days,
  `lake.influxDays` 3) and, at a site, the long buffer (30 days); the lake = all history, central only (commits every 10 min:
  shorter only multiplies small files). Site → SaaS is the zc-agent relay (streaming, strictly ordered, exact resends via
  `Zc8-Site-Seq` + direct get); never make it nak-and-move-on. History reads never pass the lake writer's last commit and
  fall back to InfluxDB per day (`lakeOrInflux`, `src/lake/duck.ts`).
- D96: a gap older than the site's DATA (a jump in its sequence) goes as files: zc-agent `catchup.go` exports hourly Parquet
  from the site's InfluxDB, signed `PUT /api/sites/backfill` -> `sites.backfill_files`, the lake imports it (`siteimport.go`,
  skipping readings it has).
- D97: server software in containers, host agents (kiozc-agent; pc-agent next) as native services that update themselves
  from the signed zc8 releases (`packages/go-agent`: own keys, SHA-256, `.prev`, rollback after 3 starts without a
  heartbeat); `GET /api/agents/release|download`, install scripts `/api/install/{agent}.sh|.ps1`, `agents.releaseBaseUrl`.
  Paired kiosk players get live points: nats-auth grants `pub.{dashboard}.>` for their screens' dashboards.
- D92: Apache-2.0 (`LICENSE`, `NOTICE`); "zc8" is a trademark (`TRADEMARKS.md`); contributions signed off (DCO, `CONTRIBUTING.md`).
- D85: the legacy writers are deleted (direct MQTT writer, ZC2X CAN pipeline); NATS is the only pipeline and installs start
  from an empty database `zc8`. Vehicle telemetry / Race still read the ZC2X subjects and the `zc2x` database, which nothing
  writes now, until they move to the NATS pipeline. `sensors.allow` is a registry flag only (the parser doesn't read it).
- Read routing (D38): a device routed (by integration profile) to an `output.influxdb3` service with
  a `read_token` is read from that service's InfluxDB (`routeDevices`); everything else as below.
  D79 replaces it with data classes (one InfluxDB 3 Core instance per class, main + `audit_{class}`; `DATA_CLASSES`)
  + `transport.storage_routes` (a stated home per org/team/class). Step 1 built: InfluxDB 3 servers in Integrations /
  Platform (`src/routes/influx.ts`, owner-only `transport.influx_*`). Step 2 built: `data_class` on models / model
  sensors / devices; the parser stamps `SensorRecord.data_class` (device > model sensor type > model > iot).
  Step 3 built: InfluxDB services link `instance_id` (server › database); `src/influx/link.ts` copies address + token.
  Step 4 built (shadow): `transport.storage_routes` + `src/influx/homes.ts` (`homeOf`); Integrations › Data storage;
  routeDevices only *compares* (`[storage-shadow]` logs, `zc8_storage_shadow_total`) until step 5 switches reads. Never change the production InfluxDB; test on
  `influxdb3-core:8181`. Read `apps/docs/src/content/docs/engineering/influxdb.md` before changing InfluxDB writes or reads.
- The timeseries API reads each org through its `input.influxdb3` transport service
  (`apps/api/src/transport/influx-read.ts`; infra.json is the fallback) and forces an `"org" =`
  filter for every org except `LEGACY_DATA_ORG`, whose history predates the tag.

# Web platform (apps/web + apps/api): orgs, teams, apps

Three distinct concepts get conflated easily because they all show up as URL segments. They
are not interchangeable, and each has exactly one real table backing it:

| Concept | What it is | Real backing row | Example |
| --- | --- | --- | --- |
| **Org** | A tenant — one customer/institution. Owns everything below it. | `auth.organization` (Better Auth, `src/db/auth/schema.ts`) | "Demo University" (`imt`) |
| **Team** | A bounded sub-product *inside* one org, with its own member list. | `auth.team` (Better Auth) **paired 1:1** with `projects.projects` (`src/db/projects/schema.ts`) — `projects.id` literally *is* the Better Auth team id, not a fresh uuid | "racing" inside `imt` |
| **App** | A *template* (maps, reports, safety, registry, query, displays, telemetry, live); a team's use of it is an **instance** (`projects.team_apps`: label + config) — DECISIONS.md D20. | templates: `APP_CATALOG` (`@zc8/types`) + UI in `apps/web/src/lib/apps.ts`; installed per org = `projects.org_apps`; instances per team = `projects.team_apps` | "Telemetria" |

An org can have zero or many teams. Each app is pinned to exactly one of those two levels —
**never both** — based on what data it actually reads, not on where it feels like it belongs:

- **Org-scoped apps** (`maps`, `reports`, `safety`, `registry`, `query`) read data that spans
  the *whole* tenant: the full campus asset/sensor registry, restaurant sensors, the safety
  committee. Scoping one of these to a single team would be wrong — "the campus map" isn't
  racing's map, it's the org's map. They live at `/{org}/{app}`.
- **Team-scoped apps** -- none since D43: every app belongs to the org and teams get grants on it (below). Historically (`telemetry`, `live`) read one team's own device/data stream — racing's
  CAN telemetry is not iot's. They live at `/{org}/{team}/{app}`.

This is *why* `maps`/`reports` moved from `/$org/$project/maps` to `/$org/maps` earlier in this
project's history (see git log around "Move maps + reports to org level") — they were nested
under a team even though their query never filtered by team, which was simply the wrong level.

## Routing tree + the public/private boundary

```
zc8.example.com/                          PUBLIC    platform root -- lists every org (apps/api's /api/public/orgs)
zc8.example.com/{org}                     PUBLIC    org's white-labeled home (tagline/body from Postgres + its team list)
zc8.example.com/{org}/{team}              PUBLIC    team's white-labeled home (tagline/body + its app list)
  │
  ├─ /{org}/maps                      PRIVATE   org-scoped app  ─┐
  ├─ /{org}/reports                   PRIVATE   org-scoped app   │  requireSession in each
  ├─ /{org}/safety                    PRIVATE   org-scoped app   │  route's own beforeLoad --
  ├─ /{org}/devices                   PRIVATE   Devices app      │  see apps/web/src/lib/
  ├─ /{org}/alerts                    PRIVATE   org-scoped app   │  (D21; reports are D22)
  ├─ /{org}/energy                    PRIVATE   org-scoped app   │  (Energy Center, D23)
  ├─ /{org}/water                     PRIVATE   org-scoped app   │  (Water Center D24; flows live in /maps, D28;
  │                                                                │   ?team= = a team's slice, D35)
  ├─ /{org}/inventory                 PRIVATE   org-scoped app   │  (Inventory D39/D81, was Warehouse: property register, equipment, storage)
  ├─ /{org}/buildings                 PRIVATE   org-scoped app   │  (Smart Buildings D40/D93/D94: the place tree, outlines,
  │                                                                │   floor plans as bytea, map layer; D42: ?tab=schedule
  │                                                                │   room bookings, ?tab=software PC search, manager teams)
  ├─ /{org}/facilities                PRIVATE   org-scoped app   │  (Facilities D44: service requests -> work orders,
  │                                                                │   red/yellow/green pins on /maps, ?request=, ?new=1)
  ├─ /{org}/testbench                 PRIVATE   org-scoped app   │  (Engine Test Benches D38; an org app since D43;
  │                                                                │   a team's view is ?team=)
  ├─ /{org}/apps                      PRIVATE   app launcher     │  (the whole catalog: open ones first, closed ones with why)
  ├─ /{org}/teams                     PUBLIC    team list        │
  ├─ /{org}/devices (New device)      PRIVATE   catalog-driven   │  (vendor -> model decides connectivity/kind; LoRaWAN: pick
  │                                                                │   ChirpStack/ThingPark to provision on; aircraft -> Drones, D55;
  │                                                                │   each network server's mirror: Administration > Integrations)
  │                                                       ─┘  require-session.ts
  │
  ├─ /{org}/telemetry, /live, /race   PRIVATE   org-scoped apps  │  (were /{org}/{team}/...: every app is an org app
  ├─ /{org}/tvs, /manufacturing       PRIVATE   org-scoped apps  │   since D43, a team's view is ?team=; no redirects for old URLs;
  │                                                                │   TVs = every zctv-agent stream, was /cameras, D75)
  ├─ /{org}/weblab                    PRIVATE   org-scoped app   │   Race D26, Cameras D27, Manufacturing D35/D80, WebLab D36)
  ├─ /{org}/irrigation                PRIVATE   org-scoped app   │  (Irrigation D51: field layouts, soil by depth, experiments)
  ├─ /{org}/drones                    PRIVATE   org-scoped app   │  (Drones D54: DJI Pilot 2 cloud, flights, routes as WPML)
  ├─ /{org}/sre                       PRIVATE   org-scoped app   │  (SRE D56: what is up/down/failing/waiting; owners/admins)
  │  workspaces (D59): one menu entry, tabs on top -- Alerts & Reports (/reports + /alerts),
  │  Smart Buildings (/buildings + /facilities), Energy & Water, Vehicle telemetry (/telemetry + /race);
  │  Manufacturing and Engine Test Benches are separate entries (D80); an app's tabs are its modules; /{org}/live = the live feed + pinned real-time charts
  ├─ /{org}/ev                        PRIVATE   org-scoped app   │  (xEV Charging D60: open to every member -- charge, my month;
  │                                                                │   managers: chargers, prices, RFID cards, statement)
  └─ /{org}/{team}/apps               PUBLIC    the team's apps (each opens the org's app as the team's view)

zc8.example.com/s/{token}                 PUBLIC    shared kiosk dashboard or Safety lobby panel (D76) (48-hex share token, revocable;
                                                 live via NATS as zp1_{token} -- DECISIONS.md D10/D11)
zc8.example.com/lab/{token}               PUBLIC    a WebLab rig's watch link (48-hex, revocable; live,
                                                 view only, no names -- D36)
zc8.example.com/w/{id}                    SIGNED IN an inventory label's QR (item id, 32 hex) -> the item, if
                                                 the viewer may see it (D39)
zc8.example.com/dji                       PUBLIC    DJI Pilot 2's third-party cloud page: pairing code -> NATS MQTT login (zdj1_, D54);
                                                 Pilot 2 then pulls zc8's routes from /api/dji/wayline/... (same token) and
                                                 pushes live video (RTMP) to a video gateway on zc8's command (dji.cmd.*)
zc8.example.com/d, /d/{screen}            DEVICE    player screens (D49): /d/{screen} = one monitor of a paired player
                                                 (zk1_ token); unpaired: a pairing code + QR
zc8.example.com/pair/{code}               SIGNED IN what a player's pairing QR opens: Displays with the code filled
zc8.example.com/{org}/kiosk               PRIVATE   Kiosk app (pair kiozc-agent players, playlists, dashboards; slug "kiosk",
                                                 schema kiosk.*, D75)
zc8.example.com/{org}/admin, /admin       PRIVATE   org admin console / platform console
zc8.example.com/accept-invitation/{id}    PUBLIC    invitation landing (sign in / sign up, verify, accept)
zc8.example.com/signup                    PUBLIC    create an account (verified email; grants nothing by itself)
zc8.example.com/start                     SIGNED IN your orgs + request a new one (approved in /admin, D16)
iot.example.edu.br/...                WHITE-LABEL a verified org domain (D17): same paths, `/` -> /{org},
                                                 /api served on the same origin by the edge

URL rules (apps/docs/src/content/docs/engineering/decisions.md D19): slugs for org/team/app, UUIDv7 for entities; team slugs
can't take app/console segments (RESERVED_TEAM_SLUGS), org slugs can't take platform routes
(RESERVED_ORG_SLUGS) -- both in @zc8/types.
```

The rule the user actually asked for and got: **only the two "home" pages (org, team) are
public — every real app is private**, no exceptions. `apps/web/src/routes/$org/route.tsx` and
`$org/$project/route.tsx` are the two public levels; every route nested under them gates itself
independently rather than relying on a parent guard, so a new app added later can't forget to
gate itself by inheriting a guard that doesn't exist at its parent.

**UI language:** every user-visible string goes through `apps/web/src/i18n` (`t("key")`): English
(`en.ts`) is the source and default, `pt-BR.ts` is typed against it so a missing key fails `tsc`.
Never hardcode UI text or `toLocaleString("pt-BR")` -- use `t` and the `fmt*` helpers there.
The Devices app (`/{org}/devices`) groups the `devices` (was `registry`) and `query` entitlements;
owners/admins get provisioning columns on its Devices table and a Groups tab; the platform console
only holds the device *model* catalog. Alerts (`/{org}/alerts`, D21) and Reports (`/{org}/reports`,
D22) run background work through `apps/api/src/jobs/leader.ts` (one replica, advisory lock); new
background jobs register there. Read stored history in-process with `src/data/series.ts`, never an
HTTP self-call; for long ranges read aggregates (`queryBuckets` / `src/data/aggregates.ts`), never raw samples --
the Energy/Water Centers load in parts (live / closed days / months) with closed days cached in the browser
(`apps/web/src/lib/day-cache.ts`, D45), and per-device closed days persist in Postgres `rollups.device_days` (`src/data/rollups.ts`, job `src/rollups/job.ts`, D46) -- summaries only, InfluxDB stays the one write. Team-owned rows (assets, Manufacturing lines) and team slices of org apps
go through `src/access/team-rights.ts` (D35): org owners/admins edit all, team leads their team's,
members view. WebLab (D36): rig kinds in `src/weblab/kinds.ts` (the server validates every parameter
against them), one controller per rig with an epoch on every command, safe state on every session end.
Time-series charts use `apps/web/src/components/charts` (`ChartGroup` + `GroupChart`: gestures, linked zoom/cursor, re-fetch detail from `settled`, series chips + the group's page-wide filter -- set `Trace.key` to the sensor_type; D47), not Recharts; large screens follow Tailwind's lg/xl/2xl (D62: Energy board widths per size, display dashboards' design `size` scaled to the TV); the Energy/Water "Charts" tab is `ChartsBoard` (one chart per asset, `sensorColor` per sensor_type; per-viewer layout in the browser, the org's in the app's config `charts`). Navigation: the sidebar lists per org Home, Apps (`/{org}/apps`, the launcher) and a Teams accordion
(each team -> `/{org}/{team}/apps`); the org/team homes are landing pages only, edited in Administration >
Public site (text, own website + links; white-label name/logo on plans with `white_label`, D41). Camera streaming goes
through TV agents ("TV agents" in the UI, zctv-agent in code: `tv.agents`, `src/tv/agents.ts`, D32/D74/D75) -- apps/api never calls MediaMTX.
**Apps belong to the org (D43):** a team's `projects.team_apps` row is a grant (role viewer/operator/manager + scope
org/owned/assets/groups/items), never a copy; `src/access/app-view.ts` (`appView`) is the one resolver -- every org-app data
route filters through it (main view = the org minus devices restricted to other teams; `?team=` = that team's grant), and
devices are the org's unless `visibility = "team"`. An org app opened with `org_apps.config.audience = "org"` is usable by every org member (D42; Smart Buildings,
so students need no team); Smart Buildings' manager teams are the teams' buildings grants (`src/buildings/access.ts`), and lab PCs
report through `tools/pc-agent` (`zpc1_` token, `POST /api/buildings/agent/report`). Devices have a `kind` (D37): `end_device`, `gateway` (identified by `gateway_id`, never `dev_eui`), `camera` or `recorder` (D71: connection in `tv.endpoints`, stream in `tv.streams`, a recorder's channels are child devices; model video in `device_models.video`, protocol code in `apps/api/src/cameras/profiles.ts`). Field agents' presence (D50): heartbeats flip `kiosk.players.agent_state`, the leader job marks silent agents offline, each change is a `fleet.agent_events` row (`src/fleet/presence.ts`); alert mode `agent_offline` watches it.

## Settings and sign-in (D61)

apps/api's environment is `DATABASE_URL` + `SECRETS_KEY` only; every other value is a setting in
`settings.platform` (owner-only) / `settings.org` (RLS), catalogued in `apps/api/src/settings/catalog.ts`
and read with `setting(key)` / `orgSetting(orgId, key)` (`src/settings/store.ts`) -- never add a new
`process.env.X` for configuration; add a catalog entry (its old variable as `env` fallback) and the
forms in /admin > Settings and /{org}/admin > Sign-in & keys pick it up. Each org's sign-in is
`@better-auth/sso` (`auth.sso_provider`, written only by `src/routes/admin-login.ts`) plus its policy
(`src/login/policy.ts`: password on/off, SSO required, auto-join). First run: `/setup` with the code the
API logs. Existing installs: `bun scripts/import-env-settings.ts`. `MAIL_DISABLED=true` keeps a test
process from sending mail.

**D75 names:** apps `kiosk` (players, schema `kiosk.*`: players, player_pairings, screens, dashboards, playlists,
dashboard_shares; API `/api/orgs/:org/kiosk`, `/api/kiosk/me`; token `zk1_`) and `tvs` (every zctv-agent stream, schema
`tv.*`: streams, endpoints, stream_shares, agents; API `/api/orgs/:org/tvs`, `/api/orgs/:org/tv/agents`, agents on
`/api/tv/agent/*`; token `ztv1_`). No old prefixes, paths or page redirects are accepted (D82: nothing was deployed).
Code follows the names too (D82): `players`/`playerPairings`/`playerId` (kiosk), `streams`/`streamShares`/`agentId`/`streamId` and
`tvAgents` (tv), modules `src/kiosk`, `src/tv`, web `features/kiosk`, `features/tvs`, `lib/kiosk`, `lib/tvs`. The agents' wire protocol keeps
its names (NATS `dsp.*`/`zctv.*`, the JSON `display`/`gatewayId` they exchange). Migration folders keep
their old names (history: drizzle/dashboards = kiosk, drizzle/security = tv, drizzle/media frozen).

**D83 vocabulary:** a *device* produces data (Devices); an *agent* is our software on an org host (Administration › Agents:
TV agents, kiosk players, lab PCs; `src/routes/agents.ts`); an *integration* is an external system (Integrations: network
servers, data storage, forwarding, OpenProject). Each service owns one integration profile (`service_id`) = its "What to
send"; there is no profile UI. Remote sites and signed fleet updates: D84 (built; step 3 = devices/apps sent to the site with the same ids, applied there by `POST /api/site/apply` (`sites.localToken`); peers = sites of kind `peer` relaying only what they share; alert mode `site`; Kubernetes runbook `production/kubernetes/nats-agents-sites`; schema `sites`, `src/routes/sites.ts`, `src/sites/agent.ts`; site agent `zc-agent`; sites owned by platform admins or Enterprise org admins (plan `sites`); updates approve-first in a maintenance window, released after canaries; the agent verifies signatures with its own keys), `apps/docs/.../engineering/sites.md`.

## Data model: Better Auth ↔ projects ↔ content

**Decisions:** `apps/docs/src/content/docs/engineering/decisions.md` is the decision register (output routing via profiles +
NATS permissions, InfluxDB per output service, typed adapter tables, encrypted secrets, MQTT → NATS
migration, RLS before the 2nd tenant, CIPA → committees, build order). Read it before changing any of
those areas; edit the entry rather than diverging in code.

**Every id is a UUIDv7** (`uuid` column, default `uuidv7()`; Better Auth generates them via
`Bun.randomUUIDv7()`) — written as 32-hex `subjectToken()` only at the NATS boundary. Full
schema map, the zc8 merge, and what was deliberately left out: `apps/docs/src/content/docs/engineering/architecture.md`
§11. zc8's "applications" are **device groups** here (`public.device_groups`); "apps" always
means UI features. **Tenant RLS (DECISIONS.md D7):** in apps/api, `db` (`src/db/client.ts`) is
request-scoped -- once a route's org is resolved (`resolveAccess`, `requireOrgAdmin`, display/share
token) it reads/writes as role `zc8_tenant` with `app.org` = that org, so Postgres hides other orgs'
rows. Use `ownerDb` only for a deliberate cross-org read, and say why in a comment. After adding a
table with `organization_id` (or a child FK'd to one), run `bun run db:rls`; production won't start
without it. Request enums: `oneOf()` (`src/lib/one-of.ts`), never `t.UnionEnum` (it injects a default into absent fields, D49). Use `src/db/jsonb.ts`'s `jsonb`, never drizzle's — the built-in one
double-encodes under the bun-sql driver.

```
auth.organization ("imt")
  │ id ────────────────────────────────────────────────────────────┐
  │                                                                 │
  └─< auth.team ("racing")                                     │
        │ id, organizationId                                       │
        │                                                           │
        └── = projects.projects.id  (same id -- FK, not a copy)     │
              ├─ slug, display_name, is_active                      │
              ├─ organization_id  (denormalized, for RLS/WHERE without a join)
              │                                                     │
              └─< projects.team_apps (team_id, app_slug)       │
                    row existence = this team uses that app         │
                    (projects.org_apps = the org has it installed)  │
                                                                     │
content.public_pages (organization_id, nullable team_id) ───────────┘
  -- the /{org} and /{org}/{team} tagline+body shown above, edited by
     changing a Postgres row (apps/api/scripts/seed-content.ts), never a redeploy

access.* / committees.* (src/db/access, src/db/committees)
  -- other org/team-scoped tables; same pattern, real FKs into
     auth.organization.id / auth.team.id, not copied identifiers
```

## What's still hardcoded (the seams to replace, not architecture to redo)

- App access (apps/docs/src/content/docs/engineering/architecture.md §3) is enforced on both sides: the catalog is
  `APP_CATALOG` in `@zc8/types`, entitlement `projects.org_apps`, team usage
  `projects.team_apps`, resolved once in `apps/api/src/access/apps.ts`. The web guards routes with
  `requireApp`; the API guards every data route with `src/access/guard.ts` (`appGuard` /
  `resolveAccess`): a session whose org (URL `:org`, else the session's active org) may use the
  app, or the platform **service token** (`SERVICE_TOKEN_HASH`; internal callers only — the Go
  MQTT registry loader via `infra.json` `registry.token`, the maps proxy via
  `IOT_TIMESERIES_TOKEN`). Still pinned to `LEGACY_DATA_ORG` (pre-tenancy data): energy/water/
  restaurant/reports. Maps (registry assets, DECISIONS.md D15) and Safety (`/api/safety`, `committees`
  schema, D8 — the separate legacy CIPA database is now only `scripts/migrate-cipa.ts`'s read-only source;
  "CIPA" survives only as the committee *type* code, Brazil's legal safety committee, D50)
  are per tenant. Registry reads/writes are scoped to the caller's org,
  and composite `(organization_id, x_id)` foreign keys make cross-org references impossible in
  the database itself. Web calls to the API must use `apiFetch` (`apps/web/src/lib/api.ts`, sends
  the session cookie). No anonymous Safety reads since D76: the lobby panels are Safety app pages
  (`/{org}/safety/panel/{work|public}`), shown by a kiosk (player token, only panels its screens show) or
  through a panel link (`/s/{token}`, committees.panel_shares).
- Admin console (DECISIONS.md D6, part 1): `/{org}/admin` (owners/admins) — members, invitations,
  teams (+ team apps, team roles lead/member), installed apps, plan & usage; `/admin` (platform
  admins, `user.role = "admin"`) — every tenant, create tenant + invite owner, change plan.
  Members/invitations/teams/team membership use Better Auth's organization client directly;
  `apps/api/src/routes/{admin,platform}.ts` cover only the zc8 layer. Better Auth hooks
  (`src/lib/auth.ts`) create a team's `projects` row and start a new org on "free";
  `syncPlanApps` keeps installed apps = the plan's apps on every plan change. Invitations require
  a **verified** email (Better Auth default) — sign-up sends a verification link; both links are
  logged by the API when no `EMAIL_HOST` is set. Part 2 (`apps/api/src/routes/admin-devices.ts`):
  Devices tab (create from the catalog, team, visibility, enable, NATS credential issue/rotate/
  revoke — token shown once), Groups tab (device groups, members, per-sensor-type visibility),
  platform Catalog (vendors, models = decoder routing keys, model sensor types;
  `scripts/seed-catalog-sensors.ts` backfills from registered sensors). Plan limits on devices/
  device groups/displays: `checkLimit` (`src/billing/limits.ts`), also on the registry's device
  create. Not yet in the console: integrations (build order step 2).
- Multi-org: login still activates the first org; the header's org switcher (shown with 2+ orgs)
  calls Better Auth `setActive` and goes to that org.
