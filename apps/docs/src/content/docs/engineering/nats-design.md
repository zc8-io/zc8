---
title: "NATS design (zc8)"
description: "The original design of zc8's NATS layer: subjects, streams, auth callout, phases."
---

You are working in the zc8 monorepo (`develop` branch): Go services (`services/input/*`,
`services/output/*`, shared `packages/go-*`, protobufs in `packages/proto`), Bun/Elysia API
(`apps/api`), Next.js web (`apps/web`), local infra in `infra/docker` and `infra/nats`.
Read `CLAUDE.md` first.

Production NATS is already running (Kubernetes, NATS 2.15.2, 3 servers, JetStream R3,
operator/JWT auth with an auth callout). Its subjects, streams, accounts and permissions
are **fixed**: the code must match them. Reference files in `infra/nats/reference/`:

| File | What it is |
| --- | --- |
| `01-bootstrap-auth.sh` | operator, accounts, role signing keys, service users (`nsc`) — **the permission source of truth** |
| `03-streams.sh` | streams and KV buckets — **the storage source of truth** |
| `auth_callout.py` | reference auth callout: the Go `nats-auth` service must behave exactly like it |
| `test_grants.py` | the 45 permission checks it passes — port them as the acceptance suite |

**Goal for now:** data from any input (ESP32 over NATS, MQTT, HTTP, gRPC, SD-card file
upload) is stored durably, decoded once, reaches the outputs and live dashboards, and
commands reach devices — all with production auth, locally with `docker compose up`. Work
in the phases of §10; each must pass its check before the next.

---

## 1. Data flow

```
ESP32 / NATS devices ──plain publish (no wait)──┐
MQTT / HTTP / gRPC adapters ──publish + ack─────┤
SD-card upload service ──publish + ack──────────┤   (backfill, throttled)
                                                ▼
                    JetStream INGEST   ingest.{org}.{device}    every input as received, 48h
                                                │ durable pull consumer "parser" (all replicas share it)
                                                ▼
                                             parser  ── decode once ──┐
                                                                      ├─▶ JetStream DATA  telemetry.data.{org}.{team}.{device}
                                                                      ├─▶ core rt.{org}.{team}.{vis}.{device}   (live; not for backfill)
                                                                      ├─▶ core pub.{dashboard}.{widget}         (public; not for backfill)
                                                                      ├─▶ KV LAST {org}.{device} (≤1/s per device, only if newer)
                                                                      ├─▶ KV GAPS {org}.{device} (missing sequence ranges)
                                                                      └─▶ core evt.{org}.{device}.online|offline
DATA ──▶ outputs (durable pull consumers: influxdb3, mqtt, http-push, grpc-push)

API ──▶ JetStream COMMANDS commands.{org}.{device} ──▶ dispatcher ──request──▶ cmd.{org}.{device} ──▶ device replies
```

Why this shape:
- **Nothing is lost between an input and the parser.** `ingest.>` is a JetStream stream, so
  the server stores even a device's plain publish. Adapters wait for the JetStream ack and
  only then acknowledge upstream (HTTP `2xx`, MQTT `PUBACK` on QoS 1, gRPC OK). If the
  parser is down, data waits in INGEST.
- **Two stored copies, written by different services:** INGEST (as received, for replay and
  reprocessing after a decoder fix) and DATA (decoded, what outputs read).
- **Input services translate protocols, the parser decodes payloads.** A new device model is
  a decoder in the parser; a new transport is an adapter. They never depend on each other.

## 2. Subjects (exact)

Tokens `{org}`, `{team}`, `{device}`, `{dashboard}` are **UUIDv7 written as 32 lowercase hex
characters, no dashes** (subject tokens can't contain dots; one form everywhere). `{vis}` is
`t` (team only), `o` (whole org) or `p` (public). Existing protobufs carrying int64 ids keep
them as payload fields; subjects always use the UUIDs.

| Subject | Kind | Publisher | Reader | Payload / headers |
| --- | --- | --- | --- | --- |
| `ingest.{org}.{device}` | JetStream `INGEST` | devices (plain), `adapters` (with ack) | parser (durable `parser`) | `IngestEnvelope` with `raw`; header `Nats-Msg-Id: {device}-{seq}` (devices) or the envelope `event_id` (adapters); header `Zc8-Backfill: true` for SD-card data |
| `telemetry.data.{org}.{team}.{device}` | JetStream `DATA` | parser | outputs, alerts, API backfill (direct get) | `DecodedPayload`; same `Nats-Msg-Id` as the input |
| `rt.{org}.{team}.{vis}.{device}` | core | parser | browsers | compact chart payload |
| `pub.{dashboard}.{widget}` | core | parser | public visitors | same, only widgets on public dashboards |
| `commands.{org}.{device}` | JetStream `COMMANDS` | API | dispatcher (durable `dispatcher`) | `CommandEnvelope`; `Nats-Msg-Id` = command id, `Nats-TTL` = expiry |
| `cmd.{org}.{device}` | core request-reply | dispatcher | device (replies once) | `CommandEnvelope` → reply `CommandAck` |
| `evt.{org}.{device}.{event}` | core | parser | dispatcher | small JSON (`online`, `offline`) |
| `svc.{user}.{instance}` | JetStream `SVC` (memory, latest only) | every service (`{user}` = its NATS user) | API (service health) | `ServiceEvent`, every 10s |
| `$KV.LAST.{org}.{device}` | KV `LAST` | parser | API (first paint) | last values |
| `$KV.GAPS.{org}.{device}` | KV `GAPS` | parser | API (what devices must upload) | missing sequence ranges |

Replace every use of `telemetry.realtime.*` (web, API, `packages/go-infra/nats`) with `rt.*`,
and every direct JetStream publish in `services/input/*` with a publish to `ingest.*`.
`telemetry.raw.*` no longer exists.

## 3. Streams and consumers

Streams are created by `03-streams.sh` (operations), **never by application code**. Services
bind to existing streams and create only their own durable consumers; if a stream is
missing, fail with a clear error.

| Stream | Subjects | Storage | Limits | Notes |
| --- | --- | --- | --- | --- |
| INGEST | `ingest.>` | file R3 | 48h / 1GiB, msg ≤ 1MiB | dedup 2m |
| DATA | `telemetry.data.>` | file R3 | 72h / 2GiB | dedup 30s, direct get |
| COMMANDS | `commands.>` | file R3 | 1h / 64MiB | per-message TTL, dedup 2m |
| SVC | `svc.>` | memory R1 | 5m, 1 per subject | heartbeats |
| KV LAST / GAPS | — | memory R3 / file R3 | 128MiB / 64MiB | |

- **Publishing with ack** (adapters, upload, parser → DATA, API → COMMANDS): async publish
  with `Nats-Msg-Id`, bounded in-flight (e.g. 512), wait for acks, retry timeouts with the
  same id (dedup makes retries safe).
- **Consumers:** durable **pull**, `AckExplicit`, ack only after the work succeeded,
  `Nak(delay)` on transient errors, `MaxAckPending` and `AckWait` sized to the work. Names:
  `parser`, `dispatcher`, `out-influxdb3`, `out-mqtt`, `out-http-push`, `out-grpc-push`.
  Several replicas of a service share one consumer (that is how they split the work).
- **Order:** per-device order is not guaranteed across parser replicas; decoders and outputs
  rely on timestamps and sequence numbers, never on arrival order.

## 4. Accounts, users and permissions

Accounts: `SYS` (ops), `AUTH` (callout + sentinel), `APP` (all data; tenants isolated by
`{org}` in subjects, enforced by permissions).

**Service users** — long-lived `.creds` files, one per service, never shared; exact copy of
`01-bootstrap-auth.sh`:

| User | Subscribe | Publish | Used by |
| --- | --- | --- | --- |
| `parser` | `_INBOX.>` | `telemetry.>`, `rt.>`, `pub.>`, `evt.>`, `$KV.LAST.>`, `$KV.GAPS.>`, `$JS.ACK.INGEST.>`, `svc.parser.>`, `$JS.API.>` | parser |
| `adapters` | `_INBOX.>` | `ingest.>`, `svc.adapters.>` | MQTT/HTTP/gRPC inputs, upload service |
| `outputs` | `_INBOX.>` | `$JS.ACK.DATA.>`, `svc.outputs.>`, `$JS.API.>` | every output |
| `dispatcher` | `evt.>`, `_INBOX.>` | `cmd.>`, `$JS.ACK.COMMANDS.>`, `svc.dispatcher.>`, `$JS.API.>` | dispatcher |
| `api` | `_INBOX.>` | `commands.>`, `$KV.LAST.>`, `$KV.GAPS.>`, `svc.api.>`, `$JS.API.>` | API |
| `admin` | all | all | operations only, never in a service |

`adapters` has no `$JS.API`: it can publish into INGEST and receive the ack, nothing else.
If a service needs a permission that isn't here, stop and write it in
[NATS changes](/docs/engineering/nats-changes/) (subject, why) instead of working around it.

**Users who log in with a token** have no creds. They connect with the **sentinel** (a bearer
user JWT in `AUTH`, allowed nothing) plus a token in `auth_token`. The server sends every such
login to the **auth callout**, which returns a user JWT signed by the role's **scoped signing
key**; the scoped key carries the permissions, the callout only sets tags.

| Token | Who | Role | Tags | Effective permissions (from the scoped key) |
| --- | --- | --- | --- | --- |
| `zd1_{device}_{secret}` | device | `device` | `org:{org}`, `device:{device}` | pub `ingest.{org}.{device}`; sub `cmd.{org}.{device}`; reply once to a request; ≤ 4 subs, 64KiB payload |
| API-issued NATS JWT | browser user | `member` | `org:{org}`, `team:{t}` per team (or `team:none`) | sub `rt.{org}.{team}.>`, `rt.{org}.*.o.>`, `rt.{org}.*.p.>`, `rt.*.*.p.>`, `_INBOX.>`; no publish |
| API-issued NATS JWT | org owner/admin | `orgadmin` | `org:{org}` | sub `rt.{org}.>`, `rt.*.*.p.>`, `_INBOX.>`; no publish |
| `zp1_{shareToken}` | public visitor | `public` | `dash:{dashboard}` | sub `pub.{dashboard}.>` |

**Callout (`services/nats-auth`, Go)** — port `auth_callout.py`: `nats.go`,
`nats-io/jwt/v2`, `nats-io/nkeys` (incl. curve keys). Queue group `auth-callout`, 2+
replicas; decrypt with the xkey (`Nats-Server-Xkey` header); device secret checked by SHA-256
+ constant-time compare against Postgres (cache ~60s); expiry 24h devices, 1h public,
≤ 15 min and never beyond the token for users; reply an `authorization_response` (not a bare
user JWT) signed by the AUTH signing key and encrypted back; any error → `"unauthorized"`;
drain on SIGTERM. A user JWT signed by a scoped key must contain **no** permissions or
limits (the server rejects it).

**Browser token.** `GET /api/nats/connect` (authenticated) returns
`{ sentinelJwt, token, wsUrl }`. `token` is a short-lived (≤ 15 min) **EdDSA** JWT issued by
the API for NATS only: `aud: "nats"`, `iss` = app URL, `sub` = user id, claim
`activeOrganizationId`. The callout verifies it against `GET /api/.well-known/jwks.json` and
reads role and teams from Postgres. The session JWT (today HS256 in `apps/api/src/db/auth.ts`,
later Better Auth) never goes to NATS. Replace `nats-credentials.ts` / `nats-ws-auth.ts`.

## 5. Connection settings (identical code, different config)

| Env | Production | Local compose |
| --- | --- | --- |
| `NATS_URL` | `tls://nats.nats.svc:4222` | `nats://nats:4222` |
| `NATS_CREDS` | `/etc/nats/nats.creds` (Secret) | `/run/nats/<user>.creds` |
| `NATS_CA` | `/etc/nats-ca/ca.crt` (ConfigMap `nats-ca`) | empty |
| `NATS_TLS_FIRST` | `true` | `false` |

Go: `nats.UserCredentials`, `nats.RootCAs` and `nats.TLSHandshakeFirst()` when set; infinite
reconnect with jitter; `Name("<service>-<instance>")`; `Drain()` on SIGTERM. Bun:
`@nats-io/transport-node`, `@nats-io/jetstream`, `@nats-io/kv`
(`tls: { handshakeFirst: true, caFile }` when set). Put this in one helper per language
(`packages/go-infra/nats`, `apps/api/src/lib/nats.ts`); no service builds its own.

Outside the cluster, URLs are never hardcoded:
- **Browser:** `wss://${location.host}/nats` in production; local
  `NEXT_PUBLIC_NATS_WS_URL=ws://localhost:4223`. `@nats-io/nats-core` `wsconnect`,
  authenticators = sentinel JWT + a token function that calls `/api/nats/connect` on every
  reconnect. First paint from the API (KV LAST); browsers can't publish, so no KV gets.
- **Devices:** URL given at provisioning — `wss://zc8.example.com/nats` (default) or
  `tls://zc8.example.com:4222` (TLS-first, SNI `zc8.example.com`); locally `ws://<host>:4223` or
  `nats://<host>:4222`.

## 6. Devices: live data over NATS

Device record (Postgres): id, org, team, visibility `t|o|p`, `secret_sha256`, active. The API
creates the secret, stores its SHA-256, shows `zd1_{device}_{secret}` once, and gives the
device its NATS URL, upload URL and the sentinel JWT.

1. Connect (WebSocket: binary frames; TCP: TLS-first in production). After `INFO`, send
   `CONNECT {"verbose":false,"pedantic":false,"headers":true,"jwt":"<sentinel>","auth_token":"zd1_…","name":"<device>"}`.
2. `SUB cmd.{org}.{device} 1`.
3. For each batch (e.g. every ~33 ms at 200 Hz — count messages, not samples):
   `HPUB ingest.{org}.{device}` with header `Nats-Msg-Id: {device}-{seq}` and an
   `IngestEnvelope` carrying a per-device monotonically increasing `seq`. No ack wait.
4. Write every batch to the SD card as well; mark it uploaded only through §7.
5. On `cmd…`: execute, publish `CommandAck` to the message's reply subject.
6. PING every 30–60s; reconnect with backoff + jitter (1–30s).

`tools/device-sim` (Go): N simulated devices doing exactly this, configurable rate,
`--reply-commands`, `--drop` (skip sequences to create gaps), `--upload` (§7). It is the
ESP32 stand-in and the load test.

## 7. Devices: SD-card backfill over HTTPS

Files go over **HTTPS, not NATS**: `esp_http_client` is mature on the ESP32, one request per
file chunk is resumable, `2xx` is a clear "stored", and it works through Kong and Cloudflare.

- **`services/input/upload` (Go, NATS user `adapters`)**: `POST /api/ingest/upload` (routed
  by Kong under `/api`), header `Authorization: Bearer zd1_…`, idempotency key
  `{device}-{firstSeq}-{lastSeq}`, body = one file chunk (≤ 5 MB) of the device's record
  format.
  1. Verify the device token (same rule as the callout).
  2. Store the chunk in S3 (Garage locally: bucket `uploads`, key
     `{org}/{device}/{firstSeq}-{lastSeq}`) — **then** answer `201` (or `200` if that key
     already exists). The device deletes its file only after `2xx`.
  3. A worker in the same service reads stored chunks and publishes each record to
     `ingest.{org}.{device}` with `Nats-Msg-Id: {device}-{seq}` and `Zc8-Backfill: true`,
     waiting for acks, throttled (e.g. 500 msg/s per service, configurable); marks the chunk
     done.
- **Parser on backfill:** writes DATA (outputs and InfluxDB get it), updates LAST only if
  newer, removes the range from GAPS, and skips `rt`/`pub`.
- **What to upload:** the parser keeps missing ranges in KV GAPS; the device asks
  `GET /api/devices/{id}/gaps` (device token) after reconnecting, or receives a
  `request_upload` command. Duplicates are harmless: InfluxDB identifies a point by
  measurement + tags + timestamp.

## 8. Services

| Service | Where | Does |
| --- | --- | --- |
| `nats-auth` | `services/nats-auth` | §4 callout |
| `parser` | `services/parser` (reuse `go-parser`, `go-pipeline`) | consumer `parser` on INGEST; device → team, vis, profile (Postgres, cache 60s); decode; DATA, rt, pub, LAST, GAPS, evt; backfill rules §7 |
| input adapters | `services/input/*` (existing) | NATS user `adapters`; publish `ingest.{org}.{device}` and ack upstream only after the JetStream ack |
| `upload` | `services/input/upload` | §7 |
| outputs | `services/output/*` (existing) | consumer on DATA, ack after write |
| `dispatcher` | `services/dispatcher` | consumer `dispatcher` on COMMANDS → `Request(cmd…, 5s)`; ack on `CommandAck`; no responders → `Nak(30s)` and retry immediately on `evt…online`; TTL drops expired commands |
| API | `apps/api` | `/api/nats/connect`, JWKS, device provisioning, gaps endpoint, commands, LAST, service health |
| web | `apps/web` | `src/lib/nats-realtime.ts` → `rt.*`, new auth flow |

Every service publishes a `ServiceEvent` to `svc.{user}.{instance}` every 10s
(e.g. `svc.outputs.influxdb3-0`).

## 9. Local docker compose (`infra/docker/docker-compose.yaml`)

Production auth, no TLS:

- **`nats-bootstrap`** (one-shot; image with `nsc` ≥ 2.15, `jq`): copies
  `infra/nats/reference/01-bootstrap-auth.sh`, runs it with `ACCOUNT_SERVER=nats://nats:4222`
  into volume `nats-keys` if empty, then writes `auth.conf` there (`operator`,
  `system_account`, `resolver: MEMORY`, `resolver_preload` — all from the script's
  `out/values-auth.yaml`) next to the `.creds`/`.nk` files. Keys never leave the volume.
- **`nats`** (`nats:2.15.2-alpine`): `infra/nats/nats.conf` at `/etc/nats/nats.conf`,
  `nats-keys` at `/etc/nats/keys`; JetStream (`store_dir /data`, 4G file, 256M memory),
  `websocket { port: 4223, no_tls: true }`, `monitor_port: 8222`, `max_payload: 1MB`,
  `include "keys/auth.conf"` (relative to the config file). Ports 4222, 4223, 8222.
  Healthcheck `wget -qO- http://localhost:8222/healthz?js-enabled-only=true`.
- **`nats-init`** (one-shot, `natsio/nats-box:0.20.1`, admin creds): runs `03-streams.sh`.
  Services `depends_on` it with `condition: service_completed_successfully`.
- **`garage`** (or MinIO) with bucket `uploads` for §7.
- `postgres` (existing) with the tables the callout and parser read.
- `nats-auth` ×2, `parser` ×2, `upload`, `dispatcher`, `out-influxdb3`, `api`, `influxdb3` —
  each mounts only its own creds file, read-only, with the env of §5.
- `web` may run on the host (`pnpm dev`).

`docker compose up` is one command; `docker compose down -v` returns to a clean state.

## 10. Phases and checks

1. **NATS, auth, streams.** `nats --creds parser.creds stream ls` → COMMANDS DATA INGEST SVC;
   anonymous connect refused; `adapters` can't call `$JS.API`.
2. **`nats-auth`.** Port `test_grants.py` to Go tests against the compose stack
   (`services/nats-auth/grants_test.go`); all 45 checks pass (device scope, member/orgadmin/
   public scope, INGEST stores a plain device publish, `adapters` ack + dedup + denials,
   parser consumer, commands TTL/dedup, a callout that grants `pub >` is refused).
3. **Parser.** device-sim → INGEST → DATA has each batch once (resend same `seq` → still
   once); `rt` and LAST update; `--drop` creates a GAPS entry. Stop the parser, publish,
   start it: everything is processed.
4. **Adapters.** HTTP input returns `2xx` only after the JetStream ack; with NATS stopped it
   returns `503` and the client retries; nothing is lost.
5. **Upload.** device-sim `--upload` sends the dropped ranges; GAPS empties; DATA and
   InfluxDB have them; no `rt` traffic for backfill; repeating an upload changes nothing.
6. **Outputs.** `out-influxdb3` restarted mid-stream: no loss, no duplicates.
7. **Commands.** online device acks; offline device gets it when it comes online; an expired
   one is never delivered.
8. **Browser.** a member sees live charts over `ws://localhost:4223`; token refresh on
   reconnect works; another org's subjects are refused.
9. **Restart NATS** during device-sim: services reconnect; every acked message is stored.

## 11. Rules

- Subjects, streams and permissions here are fixed; propose changes in
  [NATS changes](/docs/engineering/nats-changes/) instead of changing code around them.
- No credentials, seeds, `.creds`, `.nk` or generated `auth.conf` in Git.
- One creds file per service; no service uses `admin`.
- No hardcoded NATS URLs outside local-dev env defaults.
- Keep the existing protobufs; add fields rather than new envelopes.
- Update `CLAUDE.md` (NATS section, data flow, env vars) at the end.
