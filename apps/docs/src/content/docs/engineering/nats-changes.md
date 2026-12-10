---
title: "NATS: changes and gaps"
description: "Every deviation from the NATS design and every gap found building it."
---

Format: what, why, where. Only things not already decided by the fixed reference files.

## 2026-11-11 — `max_file_store`/`max_mem_store` raised (local compose)

**What:** `infra/nats/nats.conf`'s `jetstream.max_file_store` is `13G` and `max_mem_store` is
`1280M`, not the `4G`/`256M` §9 specifies.

**Why:** `01-bootstrap-auth.sh` (the fixed permission source of truth) sets the `APP` account's
JetStream ceilings to `--js-disk-storage 12GiB --js-mem-storage 1GiB`. NATS enforces an
account's declared JetStream limits against the server's actual configured capacity at
account-enable time, not just at usage time — with `max_mem_store: 256M`, the server refused to
enable JetStream for `APP` at all (`insufficient memory resources available`); raising only that
then surfaced the same failure for disk (`insufficient storage resources available`), since
`max_file_store: 4G` is also smaller than the account's 12GiB ceiling. Either error means
`nats-init` can't create any stream — nothing account-scoped works until both server caps
cover what the account is allowed to reserve. §9's 4G/256M figures don't actually fit what the
fixed script requires; this isn't a case where either source of truth needed changing, just
where the local-compose sizing note in §9 needs to catch up to it. These are ceilings the server
enforces, not disk/RAM reserved up front — actual usage stays ~3.1GiB per 03-streams.sh's own
comment. 13G/1280M leave headroom above the account's 12GiB/1GiB ceilings for the KV/SVC
buckets, which also count against these same server-wide caps.

**Where:** `infra/nats/nats.conf`.

## 2026-11-11 — local compose runs a real 3-node NATS cluster, not 1 node

**What:** `infra/docker/docker-compose.yaml` runs three `nats` server instances (`nats-1`,
`nats-2`, `nats-3`, clustered), not the single `nats` service §9 describes. Each shares the
same `nats-keys` volume (operator/accounts are cluster-wide, not per-node) and the same
`nats.conf`, parameterized per node via `NATS_SERVER_NAME`/`NATS_ROUTE_1`/`NATS_ROUTE_2`. Exposed
on the host as `4222`/`4232`/`4242` (client), `4223`/`4233`/`4243` (websocket),
`8222`/`8223`/`8224` (monitor) — matching `infra/nats/reference/test_grants.py`'s own
`URLS`/`SVC_URLS` port numbering (`:4222`, `:4232`, `:4242`), not a number I picked.

**Why:** `03-streams.sh` (the fixed storage source of truth) hardcodes `--replicas 3` for
INGEST, DATA, COMMANDS, and the LAST/GAPS KV buckets — matching production's "3 servers,
JetStream R3." A single NATS server refuses to create an R3 stream at all
(`replicas > 1 not supported in non-clustered mode`), so `nats-init` can't succeed against one
node no matter how the account/server storage limits are sized. The fixed script leaves no R1
option for these streams; standing up a real 3-node cluster locally is what actually satisfies
it without touching stream replica counts, which rule 11 reserves for a documented exception,
not a silent workaround. `test_grants.py`'s own hardcoded 3-URL list (even inside what its
docstring calls `test/local-cluster.sh`) is independent confirmation this was the intended local
shape — Phase 2 needs it anyway to run that suite at all.

**Where:** `infra/docker/docker-compose.yaml`, `infra/nats/nats.conf` (added a `cluster {}`
block with env-var-interpolated `server_name`/`routes`, present unconditionally — harmless for
a hypothetical future single-node deployment, since an empty/self-only route list just never
finds a peer).

## 2026-11-11 — `cluster.no_advertise: true` (local compose only)

**What:** `infra/nats/nats.conf`'s `cluster {}` block has `no_advertise: true`, not in §9 at
all (§9 predates the 3-node cluster finding above).

**Why:** Without it, each node's protocol `INFO` message gossips its own Docker-internal IP
(e.g. `172.19.0.4:4222`, from the `telemetry` bridge network) to every connecting client via
`connect_urls` — standard NATS cluster-awareness, so clients can fail over to any member. A
client connecting from the *host* (not another container) via the port-forwarded
`127.0.0.1:4222` has no route to `172.19.0.4` at all; discovered this when `grants_test.go`'s
`rejected()` checks (and, before that, the whole test binary) were taking ~12-14s each instead
of failing in milliseconds — `go test -v` kept printing `=== RUN` for each subtest with nothing
obviously wrong until the suite blew past a 60s timeout and panicked with a full goroutine dump.
That dump is what actually showed it: a goroutine stuck in `net.(*netFD).connect` dialing
`172.19.0.4:4222`, well past the `nats.Timeout(4*time.Second)` I'd set on the client, which only
bounds the *first* dial, not a server-discovered one picked up mid-handshake. `no_advertise`
stops a node from gossiping cluster members' addresses to clients at all — each client just
stays on whichever single node it originally dialed, no auto-failover across members. Real
production doesn't hit this (each node there has a real routable per-node address, not a
Docker-bridge IP); it's purely a side effect of port-forwarding 3 containers onto one host's
loopback for local compose, so disabling it locally costs nothing production needs.

**Where:** `infra/nats/nats.conf`.

## 2026-11-12 — no protobuf toolchain in this repo; envelopes are JSON Go structs

**What:** `packages/go-proto` defines `IngestEnvelope`, `DecodedPayload`, `CommandEnvelope`,
`CommandAck`, `ServiceEvent` (and the compact `RtPoint`/`EvtMessage`/`GapsState`/`LastState`
shapes) as plain Go structs with `json` tags, not generated protobuf types.

**Why:** §11 says "keep the existing protobufs; add fields rather than new envelopes" — but no
`.proto` file exists anywhere in this repo, there is no `packages/proto` directory, and neither
`protoc` nor `buf` is installed. There is nothing to keep. Building a protoc/buf pipeline from
scratch wasn't itself specified by any phase's check, so `packages/go-proto` fills the same role
(one shared type per envelope, one place to change) with JSON wire encoding instead. Swapping to
real protobuf later only touches this package's `Marshal`/`Unmarshal` calls — never the subjects,
streams, or the services that publish/consume them.

**Where:** `packages/go-proto` (new package).

## 2026-11-12 — `packages/go-infra/nats` created now, not earlier

**What:** The shared Go NATS connection helper §5 asks every service to use (creds, root CA,
TLS-first, reconnect-with-jitter, `Name("<service>-<instance>")`, drain-on-signal) didn't exist
before Phase 3. `services/nats-auth` (Phase 2) still inlines its own `nats.Connect` call and is
left as-is rather than churned mid-phase to adopt the new helper; it's a narrow, intentional
exception. `services/parser` and `tools/device-sim` (Phase 3) use the shared helper from the
start. Worth revisiting nats-auth's own connect call in Phase 9's final pass.

**Why:** Nothing used two Go services talking to NATS until Phase 3, so there was nothing to
share yet. The helper also fixes two gaps the inlined nats-auth version has: no reconnect
jitter (fixed 2s `ReconnectWait`) and no per-instance name (`Name("nats-auth")`, not
`Name("nats-auth-<instance>")`) — both called out in §5 ("infinite reconnect with jitter",
`Name("<service>-<instance>")`).

**Where:** `packages/go-infra/nats` (new package).

## 2026-11-12 — device profile lookup (parser) is a stub file, same gap as nats-auth's identity

**What:** `services/parser/internal/devices.go`'s `StubDeviceProfiles` reads device ->
org/team/visibility/device_model/device_submodel from a JSON file (`DEVICE_PROFILES` env var,
cached 60s), not Postgres.

**Why:** §8 says the parser needs "device -> team, vis, profile (Postgres, cache 60s)" — but,
same as `services/nats-auth/internal/identity.go`'s already-documented gap, no devices table
with org/team/visibility columns exists in this repo yet (no Better Auth integration, no such
Postgres schema). The `DeviceProfiles` interface is the seam: swap the stub for a Postgres-
backed implementation without touching `internal/consumer.go` or `internal/decode.go`.

**Where:** `services/parser/internal/devices.go`; local-dev fixture committed at
`infra/nats-auth-dev/device-profiles.json` (not secret — a device id -> routing-metadata map,
no credentials).

## 2026-11-12 — `tools/device-sim` authenticates with a service creds file, not the zd1_ token flow

**What:** `tools/device-sim` connects with `NATS_CREDS` (a plain creds file, e.g. the
`adapters` role) and publishes directly to `ingest.{org}.{device}`, instead of doing §6's real
device protocol (sentinel JWT + `auth_token: zd1_{device}_{secret}`, resolved by the `nats-auth`
callout).

**Why:** `services/nats-auth` isn't deployed as a standing docker-compose service yet (see the
next entry) — it only runs as a test subprocess inside `grants_test.go`. Standing it up just to
let `device-sim` log in the "real" way would re-prove the auth callout, which Phase 2's 43
grants checks already cover exhaustively; `device-sim`'s actual job for Phase 3 is generating
realistic INGEST traffic for the parser to decode, and a service-creds publish does that
identically from the parser's point of view (it doesn't know or care who published a message).
Worth revisiting once `nats-auth` is a standing service (Phase 9, or whenever Phase 8's browser
work needs it running continuously anyway) so `device-sim` can also load-test the callout path.

**Where:** `tools/device-sim/main.go`.

## 2026-11-12 — `nats-auth` still not a standing docker-compose service

**What:** Phase 1's `infra/docker/docker-compose.yaml` doesn't run `nats-auth` as a
long-lived service (§9 calls for `nats-auth ×2`). It currently only runs as a subprocess
`grants_test.go` spawns and kills per test run.

**Why:** No phase's stated check requires it running continuously yet — Phase 2's check is
"all 43 grants checks pass," satisfied via the test's own subprocess spawning. Phase 3 doesn't
need it either (see the `device-sim` entry above). Deploying it for real needs a committed
local-dev Better Auth stub keypair (nats-auth's `BETTER_AUTH_PUBKEY` is a hard startup
requirement) in addition to the device-profiles-shaped identities file, which is more setup
than either phase's check demands. Deferred to whichever of Phase 8 (browser auth) or Phase 9
(final `docker compose up` pass) actually needs a continuously-running callout first, rather
than built speculatively now.

**Where:** `infra/docker/docker-compose.yaml` (not yet changed for this).

## 2026-11-12 — `services/parser`'s Docker image runs as root, not a non-root `appuser`

**What:** Unlike `services/input/mqtt/Dockerfile`'s non-root `appuser` pattern,
`services/parser/Dockerfile`'s final scratch stage has no `USER` directive (so it runs as root,
the only user scratch has).

**Why:** `NATS_CREDS` is a volume-subpath mount of `parser.creds`, which
`infra/nats/reference/01-bootstrap-auth.sh` (fixed) writes `0600 root:root` inside the
`nats-keys` volume. A non-root reader can't open it, and local Docker Compose has no
Kubernetes-`fsGroup` equivalent to relax that for a mounted Secret volume (which is how
production presumably reconciles a least-privilege container with a root-owned creds file).
`infra/docker/nats-init`'s container hits this identical constraint reading `admin.creds` and
is likewise root (the `natsio/nats-box` image's default user) — this just makes the same
already-accepted tradeoff explicit for `parser` instead of silently dropping the `USER`
directive without explanation.

**Where:** `services/parser/Dockerfile`.

## 2026-11-12 — only an HTTP adapter was built; MQTT/gRPC adapters are deferred, not migrated

**What:** Phase 4 adds `services/input/http` (new), publishing to `ingest.{org}.{device}` with
ack-before-upstream-ack exactly per §1/§4. The existing `services/input/mqtt` and
`services/bridge/chirpstackv4` are untouched -- they still decode and write straight to
InfluxDB3 (the pre-NATS-redesign pipeline this `CLAUDE.md` documents), not via `ingest.>`.

**Why:** §10 phase 4's check only names an HTTP input ("HTTP input returns 2xx only after the
JetStream ack..."). `services/input/mqtt` is a real, currently-working production path for
existing LoRaWAN/MQTT devices; rewiring it to publish raw payloads to `ingest.>` and delete its
own decode step (now duplicated by `services/parser`) is a real migration of live
infrastructure, not something to do speculatively alongside building a brand-new adapter from
a clean slate. Building `services/input/http` fresh against the new contract, while leaving the
working MQTT path alone until it's explicitly in scope, avoids touching something that isn't
broken while still satisfying the stated check.

**Where:** `services/input/http` (new); `services/input/mqtt`, `services/bridge/chirpstackv4`
unchanged.

## 2026-11-12 — the HTTP adapter can't check "does stream INGEST exist" at startup

**What:** `services/input/http/main.go` has no equivalent of `services/parser`'s
`js.Stream(ctx, "INGEST")` existence check at startup. A missing/misconfigured stream surfaces
only at request time (the same `js.Publish` error path as NATS being down -- both answer 503).

**Why:** Tried the same check `services/parser` does and it failed immediately in testing:
`nats: permissions violation: Permissions Violation for Publish to
"$JS.API.STREAM.INFO.INGEST"`. §4's permission table is explicit that "`adapters` has no
`$JS.API`: it can publish into INGEST and receive the ack, nothing else" -- confirmed the hard
way. Publishing-with-ack itself doesn't need `$JS.API` (it's a core publish to a stream-bound
subject plus waiting on the server's ack reply), only read-only introspection calls like
`STREAM.INFO` do, and `adapters` is deliberately denied all of them. This is §11 territory: the
reference permissions are fixed, so the code changes, not the other way around.

**Where:** `services/input/http/main.go`.

## 2026-11-12 — Garage, not MinIO, for §7/§9's S3-compatible upload storage

**What:** `infra/docker/docker-compose.yaml` runs `dxflrs/garage:v1.0.1` (single node,
`replication_factor = 1`) for the `uploads` bucket, not MinIO.

**Why:** §9 explicitly allows either ("garage (or MinIO)"), and MinIO was tried first for its
simpler env-var bootstrap — but every MinIO image tried (`minio/minio`, `minio/mc`, both
`:latest` and pinned release tags, on both Docker Hub and `quay.io/minio/*`) returned "pull
access denied" / 401, confirmed empirically. MinIO's images now require a Docker Hub login
even to anonymously pull, which local compose can't assume. Garage's `dxflrs/garage` image
pulls freely and speaks the same S3 API `services/input/upload`'s `minio-go` client already
targets — switching back is a `docker-compose.yaml`/`garage.toml` change only, not a code
change, if MinIO's access policy ever reopens.

**Where:** `infra/docker/docker-compose.yaml`, `infra/garage/garage.toml` (new),
`infra/docker/garage-init/*` (new — see the next two entries for why it's a separate image and
what its bootstrap sequence does).

## 2026-11-12 — a separate `garage-init` image, because Garage's own image has no shell

**What:** `infra/docker/garage-init/Dockerfile` builds a tiny `alpine` + `bash` image with just
the `/garage` binary copied in, rather than reusing `dxflrs/garage:v1.0.1` directly for the
bootstrap step the way `nats-init` reuses `natsio/nats-box` for NATS's own bootstrap.

**Why:** `dxflrs/garage`'s image has no shell at all (`docker run ... --entrypoint sh` fails
with "executable file not found") — confirmed empirically. The bootstrap needs several
sequential `garage` CLI invocations (resolve node id, assign + apply layout, create bucket,
import key, grant access) with retries while waiting for the server to come up, which needs a
shell. Same reasoning as `infra/docker/nats-bootstrap/Dockerfile` bundling `nsc` into alpine
for an analogous reason, just discovered the hard way instead of anticipated.

**Where:** `infra/docker/garage-init/Dockerfile`, `infra/docker/garage-init/entrypoint.sh`.

## 2026-11-12 — Garage's access key id/secret must match its own strict formats

**What:** `infra/docker/garage-init/entrypoint.sh`'s fixed dev key is
`GKa1b2c3d4e5f6a1b2c3d4e5f6` / `ad59312d1d7f1e007e0e43253a45ecd6e71316e801efe7dd464bdb2ab8fe33f9`
— not an arbitrary string.

**Why:** `garage key import <id> <secret>` rejects anything else: the id must be `"GK"` + 24
hex chars, the secret exactly 64 hex chars ("Invalid key format" otherwise) — found by trying
a plain descriptive string first and reading the error. Also discovered empirically: `garage`'s
`--rpc-host` flag needs a literal IP, not the compose service's DNS name (`garage`) — it fails
parsing with "Invalid RPC remote node identifier" on a hostname even though the string is
otherwise well-formed — so the entrypoint resolves `garage`'s IP via `getent hosts` first.

**Where:** `infra/docker/garage-init/entrypoint.sh`.

## 2026-11-12 — a re-uploaded (already-processed) chunk gets a fresh 201, not a cached 200

**What:** `services/input/upload`'s `PutIfAbsent` check only sees a chunk as "already exists"
if its S3 object is still present. `internal/worker.go`'s `ProcessChunk` deletes the object
once every record in it has been republished (the §7-described "done" marker) — so re-POSTing
the *same* `Idempotency-Key` after that point stores a new object and republishes again,
answering `201` a second time instead of the `200` §7 describes for "that key already exists".

**Why:** Verified this doesn't actually lose the "repeating an upload changes nothing" property
§10 phase 5 asks for: the republish uses the same `Nats-Msg-Id` (`{device}-{seq}`) both times,
so JetStream INGEST's own 2-minute dedup window collapses the retry — confirmed by re-POSTing
immediately after a successful backfill and seeing the DATA stream's message count stay flat.
Outside that 2-minute window, a very-late retry *would* republish and decode a second time, but
§7 itself says this is fine ("Duplicates are harmless: InfluxDB identifies a point by
measurement + tags + timestamp"). Keeping the S3 object around indefinitely after success just
to serve a cosmetically correct `200` on a near-certainly-never-happening late retry isn't worth
the extra storage/bookkeeping; documenting the actual behavior here instead.

**Where:** `services/input/upload/internal/worker.go`, `services/input/upload/main.go`.

## 2026-11-12 — no `GET /api/devices/{id}/gaps` endpoint; device-sim doesn't query one

**What:** §7's "device asks `GET /api/devices/{id}/gaps` ... after reconnecting" endpoint
doesn't exist in `apps/api`. `tools/device-sim --upload` instead uploads exactly the sequence
numbers it itself passed to `--drop` during the run — it already knows what it dropped, so it
never needs to ask anything what's missing.

**Why:** That endpoint belongs in `apps/api` (Bun/Elysia, TypeScript) and would need a NATS KV
client there (`@nats-io/kv`) that doesn't exist in this repo yet — a separate, larger thread
from this phase's own Go-only scope, and no phase's stated check requires it (§10 phase 5 only
asks that `device-sim --upload` sends the dropped ranges and GAPS empties, which it does without
this endpoint). `services/parser` already maintains KV GAPS correctly regardless of who reads
it; adding the read-side HTTP endpoint is deferred, not blocked on anything built so far.

**Where:** Not yet built (`apps/api`); `tools/device-sim/main.go` tracks its own drops instead.

## 2026-11-12 — new DATA-stream InfluxDB3 output lives at `services/output/data-influxdb3`

**What:** The §8 "out-influxdb3" consumer is a new service at `services/output/data-influxdb3`,
not `services/output/influxdb3`.

**Why:** `services/output/influxdb3` already exists in this repo for a different, unrelated
pipeline sharing the monorepo (ZC2X's own CAN-bus telemetry, consuming stream `ZC2X_TELEMETRY`,
module `the earlier zc2x repository: ...`) -- same naming collision already noted for
`services/input/nats`'s simulator in Phase 3's recon. The new service writes decoded
`DecodedPayload` records as `sensor_data` points using the exact same measurement/tag
convention `services/input/mqtt`'s own writer and this repo's `CLAUDE.md` already document
(`sensor_type`, `device_model`, `device_id`, `provider`, `dev_eui`) into the same `iot_sensors`
database -- so both pipelines' points are indistinguishable in storage regardless of which one
decoded a given reading.

**Where:** `services/output/data-influxdb3` (new).

## 2026-11-12 — `nats-auth` becomes a standing docker-compose service; `device-sim` drops its
service-creds shortcut

**What:** `infra/docker/docker-compose.yaml` now runs `nats-auth-0`/`nats-auth-1` continuously
(§9's "nats-auth ×2"), and `tools/device-sim` logs in with the real §6 device protocol
(sentinel JWT + `zd1_{device}_{secret}`) for every mode, not just `--upload`. The two
previously-documented gaps above ("`tools/device-sim` authenticates with a service creds
file" and "`nats-auth` still not a standing docker-compose service") are resolved by this
entry, not superseded by a new one.

**Why:** Phase 7's `--reply-commands` needs to subscribe `cmd.{org}.{device}` -- a permission
only the `device` role has (§4's table); the `adapters` creds Phase 3/4 used for convenience
can't do this. Getting a real device-scoped user JWT means going through the actual callout,
so `nats-auth` had to become a standing service rather than a per-test subprocess. Needed a
`BETTER_AUTH_PUBKEY` (nats-auth's hard startup requirement) that didn't exist yet:
`infra/nats-auth-dev/ba-dev.{pub,priv}.pem` is a freshly generated, committed, clearly-marked
local-dev-only Ed25519 keypair (not real Better Auth) -- same "commit dev secrets in plaintext"
convention this repo already uses elsewhere (see `docker-compose.yaml`'s `influxdb3-explorer`
comment). `infra/nats-auth-dev/identities.json` (already created in Phase 5 for the upload
service's own device verification) already had everything nats-auth's `StubResolver` needs for
this same test device, reused as-is.

**Where:** `infra/docker/docker-compose.yaml` (`nats-auth-0`/`nats-auth-1`, new);
`services/nats-auth/Dockerfile` (new -- this service had none before, since it only ever ran
as a `grants_test.go` subprocess); `infra/nats-auth-dev/ba-dev.pub.pem`,
`infra/nats-auth-dev/ba-dev.priv.pem` (new); `tools/device-sim/main.go`.

## 2026-11-12 — dispatcher's online-triggered retry never touches JetStream ack state

**What:** `services/dispatcher/internal/dispatch.go`'s `OnDeviceOnline` stores and replays a
`proto.CommandEnvelope` (plain data), not the original `jetstream.Msg` -- it never calls
`Ack`/`Nak` on anything.

**Why:** The first version stored the `jetstream.Msg` itself so the courtesy retry could Ack
it directly on success. Testing with `tools/device-sim --reply-commands` surfaced a real
race: a message can only be acked *or* nak'd once per delivery; `deliver()` had already
Nak'd it (that's how it ended up in `pending` in the first place), so the courtesy retry's own
Nak/Ack on that same delivery was rejected by the server (`nats: message was already
acknowledged`), observed directly in `/tmp/dispatcher0.log` during testing. The fix: the
courtesy retry is now a side-effect-free "ping the device early" attempt that never touches
ack state at all; the message's real JetStream lifecycle (ack/nak) stays exclusively owned by
`deliver()`, called only from the main consume loop on a *fresh* delivery. If the courtesy
ping succeeds, the device just acks the natural redelivery again when it arrives (harmless,
same as every other at-least-once path in this design).

**Where:** `services/dispatcher/internal/dispatch.go`.

## 2026-11-12 — `evt.{org}.{device}.online` can fire more than once per real reconnect

**What:** No code change here, a recorded observation: with 2 parser replicas (`parser-0`/
`parser-1`), a device's first live message after both replicas' in-memory "known devices"
state has been reset (e.g. both containers restarted) can make *both* replicas independently
decide "this device wasn't known to me yet" and each publish its own `evt…online` -- so the
dispatcher's `OnDeviceOnline` can run more than once for a single actual transition.

**Why:** `services/parser/internal/consumer.go`'s per-replica `lastSeen` map (Phase 3) was
never meant to be an exactly-once signal across replicas -- §3 already says "per-device order
is not guaranteed across parser replicas" for the data path, and the same lack of
cross-replica coordination applies to this evt-emission side effect. Confirmed harmless by
construction: `OnDeviceOnline` is a no-op once `deliver()` has already cleared `pending[key]`
on a real ack, and even an extra successful courtesy ping just makes the device re-ack a
command it's about to re-receive naturally anyway. Not worth adding cross-replica
coordination (a lock, a KV-based "already announced" flag) to de-duplicate a side effect
that's already safe to receive twice.

**Where:** `services/parser/internal/consumer.go` (unchanged, just the relevant file).

## 2026-11-12 — real Better Auth replaces the `/api/nats/connect` query-param stub

**What:** `apps/api` now has a real `better-auth` (1.7.22) integration (`src/lib/auth.ts`,
organization plugin with `teams.enabled: true`), real tables under a new `auth` Postgres
schema, and `apps/web` has a real login page + session-gated routes + sign-out. The
`userId`/`org` query-param stand-in `GET /api/nats/connect` started with (see its own earlier
CHANGES.md entry) is gone -- it reads `auth.api.getSession()` instead.

**Why:** The user asked for this directly, and it closes the single biggest documented gap in
this whole build ("no session/user system exists anywhere"). Checked `github.com/
the earlier zc8 repository` first for its own "Better Auth integration" to avoid duplicating work --
it turned out to be a hand-rolled HS256 JWT with unsalted SHA-256 passwords and numeric org
ids, not the actual npm package, so there was nothing to reuse but the naming vocabulary.
`defaultTeam.enabled` (an organization-plugin option, default `true`) had to be turned off
explicitly: it auto-creates a team named after the org on every `createOrganization` call and
silently joins the creator to *that* one instead of the real team created right after --
found by inspecting the actual rows after a first seed run and seeing two teams, with
`team_member` pointing at the wrong one.

**Where:** `apps/api/src/lib/auth.ts`, `apps/api/src/db/auth/schema.ts` (new), `apps/api/
scripts/seed-auth.ts` (new, idempotent — 1 org "imt", 1 team "racing", 1 user
`admin@example.com`), `apps/api/src/routes/nats.ts`, `apps/web/src/lib/auth-client.ts` (new),
`apps/web/src/lib/require-session.ts` (new), `apps/web/src/routes/login.tsx` (new),
`apps/web/src/routes/$org/$project/route.tsx` (sign-in/out top bar), `apps/web/src/routes/
$org/$project/{telemetry/route,maps,reports,live}.tsx` (the actual `beforeLoad` gates --
deliberately not at `$org` or `$org/$project` itself, which stay public).

## 2026-11-12 — two framework-level fixes needed to make Better Auth work at all here

**What:** (1) `apps/api/tsconfig.json`'s `module`/`moduleResolution` changed from `node16`/
`node16` to `preserve`/`bundler`. (2) `apps/api/src/index.ts` mounts Better Auth path-less
(`.mount(auth.handler)`), not `.mount("/api/auth", auth.handler)`.

**Why:** (1) `better-auth` ships ESM-only (no CJS build); under `node16` module resolution,
TypeScript treats every file in a `"type"`-less `package.json` as CommonJS and refuses a
static `import` of an ESM-only package (`TS1479`). Adding `"type": "module"` to fix that
instead broke ~40 *other* files across the codebase, which all rely on extensionless relative
imports that `node16` resolution requires to carry an explicit `.js` suffix once the package
is ESM — far too invasive for what should be a load-bearing but narrow fix. `bundler`
resolution (Bun's own project-template default) accepts both without requiring either change.
(2) Elysia's path-form `.mount(path, handler)` strips `path` from the request URL before
calling the handler; Better Auth's own handler expects the *full* URL including its
`basePath` (default `/api/auth`) since it does that exact same strip internally — doubly
stripping 404'd every request, caught by testing `POST /api/auth/sign-up/email` directly
before assuming the mount "just worked."

**Where:** `apps/api/tsconfig.json`, `apps/api/src/index.ts`.

## 2026-11-12 — `AUTH_SECURE_COOKIES` / `NATS_JWT_ISSUER` split from `APP_URL`

**What:** Better Auth's session cookie now has its own `advanced.useSecureCookies` flag
(env `AUTH_SECURE_COOKIES`, default `true`), and the NATS browser JWT's `iss` claim reads a
dedicated `NATS_JWT_ISSUER` env var — neither reuses `APP_URL` anymore.

**Why:** Both bugs came from the same original mistake: pointing `APP_URL` at
`https://app.zc8.test` (needed only to satisfy `services/nats-auth`'s hardcoded stub issuer
check) made Better Auth infer "production," which set `Secure`-flagged cookies the browser
silently refuses to store over local `http://localhost`. First sign-up request *looked*
successful (200, user row created) but the cookie never actually reached the browser in a
real session — caught by inspecting the raw `Set-Cookie` header, not just the response body.
`APP_URL` now means what Better Auth's own docs say it means (this API's real address);
`NATS_JWT_ISSUER` carries the unrelated, already-documented test-fixture constant.

**Where:** `apps/api/src/lib/auth.ts`, `apps/api/src/routes/nats.ts`,
`infra/docker/docker-compose.yaml` (`api` service env).

## 2026-11-12 — nats-auth's stub identities now also know the real seeded user/org

**What:** `infra/nats-auth-dev/identities.json`'s `memberships` map has a second entry keyed
by the real seeded user's Better Auth id (not "alice"), and `infra/nats-auth-dev/device-
profiles.json` has a second device under the real seeded org, for end-to-end testing.

**Why:** The first real-login test proved the whole chain down to `services/nats-auth`
itself denying the connection: the browser JWT's `sub`/`activeOrganizationId` are real Better
Auth ids now, which the stub's `STUB_IDENTITIES` (keyed by test-fixture names like "alice")
had never seen. This is the exact, already-documented gap (`services/nats-auth/internal/
identity.go`'s own header comment: "production needs Postgres... neither exists in this repo
yet") surfacing concretely rather than abstractly -- adding the real ids to the fixture is
the pragmatic unblock; swapping the stub for a real Postgres-backed resolver reading
`auth.member`/`auth.organization` directly is the real fix, still open.

**Where:** `infra/nats-auth-dev/identities.json`, `infra/nats-auth-dev/device-profiles.json`.

## 2026-11-12 — `grants_test.go` now requires the standing `nats-auth` containers stopped

**What:** `services/nats-auth/grants_test.go` must be run with `nats-auth-0`/`nats-auth-1`
(the Phase 7 standing service, see above) stopped -- `docker compose stop nats-auth-0
nats-auth-1` first. Documented at the top of the test file itself.

**Why:** Both the test's own 2 spawned `nats-auth` processes and the persistent containers
subscribe `$SYS.REQ.USER.AUTH` under the same `"auth-callout"` queue group -- NATS load-balances
across *every* subscriber in a queue group regardless of which process started it. Confirmed by
running the suite with the containers up: some logins failed with `Authorization Violation`
because they got routed to a persistent container whose `STUB_IDENTITIES` doesn't know the
test's freshly-generated random fixture org/device/users. Stopping the containers for the
duration of the test run (and starting them back up after -- verified logs clean afterward) is
the right fix: in real production there's exactly one set of `nats-auth` replicas, so this
collision is purely an artifact of the test suite building its *own* separate replicas for
isolation, which only ever worked because no persistent instance previously existed to compete
with.

**Where:** `services/nats-auth/grants_test.go` (comment only, no behavior change).

## 2026-11-12 — `GET /api/nats/connect` returns `sentinelCreds`, not a bare `sentinelJwt`

**What:** `apps/api/src/routes/nats.ts`'s response has a `sentinelCreds` field (the full
`sentinel.creds` file content -- JWT and nkey seed together), not the literal `sentinelJwt`
§4 names.

**Why:** Found by building the actual browser connection: `@nats-io/nats-core`'s
`jwtAuthenticator(jwt, seed?)` needs the seed too to sign the server's nonce challenge locally
-- without it, the connection can't even reach the point where the auth callout gets invoked.
Every Go service already does the equivalent via `nats.UserCredentials(path)` (whole creds
file); `credsAuthenticator(credsBytes)` is `@nats-io/nats-core`'s exact parallel for the
browser. The sentinel's seed costs nothing to hand over (§4: "allowed nothing" -- zero
permissions of its own; the auth callout's per-connection response is what actually grants
anything), so there's no security reason not to just serve the whole file. Verified against the
real compose stack: a Node script using `credsAuthenticator` + `tokenAuthenticator` against
this exact endpoint connected, got member permissions, and received a live `rt.*` message
published by the real parser.

**Where:** `apps/api/src/routes/nats.ts`, `apps/web/src/lib/nats-realtime.ts`.

## 2026-11-12 — no session/user system exists; `userId`/`org` are explicit query params

**What:** `GET /api/nats/connect?userId=...&org=...` reads identity from query params, not an
authenticated session. `apps/web`'s new `/$org/$project/live` route likewise reads `userId`
from a URL search param (default `"alice"`), not a resolved session.

**Why:** Confirmed by direct inspection: there is no Better Auth integration, no session
middleware, and no HS256 JWT anywhere in `apps/api` today -- `apps/api/src/registryAuth.ts`'s
own comment already says as much for its own, unrelated bearer token. This is the same
stub-and-document pattern every other NATS phase used for an equivalent missing piece
(`services/nats-auth`'s `StubResolver`, `services/parser`'s `StubDeviceProfiles`): swap the
query params for a real session read once Better Auth exists, without touching the signing/
JWKS logic below it.

**Where:** `apps/api/src/routes/nats.ts`, `apps/web/src/routes/$org/$project/live.tsx`.

## 2026-11-12 — `APP_URL` must equal nats-auth's hardcoded stub issuer, not the real app URL

**What:** `infra/docker/docker-compose.yaml`'s `api` service sets
`APP_URL=https://app.zc8.test`, not `apps/web`'s real address.

**Why:** `services/nats-auth/internal/identity.go`'s `NewStubResolver` hardcodes
`baIssuer: "https://app.zc8.test"` (a Phase 2 test-fixture constant, matching
`grants_test.go`'s own `baToken` helper) and rejects any other `iss` claim
(`jwt.WithIssuer(s.baIssuer)`). Found the hard way: the first end-to-end browser connection
attempt failed with `token has invalid claims: token has invalid issuer` until `APP_URL` was
set to match. Not config-driven on the nats-auth side yet -- worth making `baIssuer` an env
var there instead of a hardcoded stub constant, but out of scope for just wiring the browser
path end-to-end.

**Where:** `infra/docker/docker-compose.yaml` (`api` service); not changed:
`services/nats-auth/internal/identity.go`.

## 2026-11-12 — `nats-bootstrap` also writes a world-readable copy of `sentinel.creds`

**What:** `infra/docker/nats-bootstrap/entrypoint.sh` additionally copies
`sentinel.creds` to `sentinel-readable.creds` (mode 0644) after running the fixed bootstrap
script; `docker-compose.yaml`'s `api` service mounts that copy, not the original.

**Why:** Same root-owned-0600-creds-vs-non-root-container problem as `services/parser`'s
Dockerfile (see its own `CHANGES.md` entry above), but `apps/api`'s container runs as a
non-root `bun` user by its own existing Dockerfile convention (unlike the Go services, which
were made to run as root specifically for this) -- running `apps/api` as root to work around
one file's permissions wasn't the right tradeoff for an app with a much larger existing
dependency surface. The sentinel creds carry zero inherent permissions (§4: "allowed
nothing"), so relaxing only this one file's mode -- while every other `*.creds` file stays
`0600 root:root`, untouched -- costs nothing security-relevant. `01-bootstrap-auth.sh` itself
(the fixed reference script) is never modified; this is purely an addition to this repo's own
wrapper around it, same as `nats-bootstrap/entrypoint.sh` already does for the `auth.conf`
conversion step.

**Where:** `infra/docker/nats-bootstrap/entrypoint.sh`, `infra/docker/docker-compose.yaml`
(`api` service's volume mount).

## 2026-11-13 — Postgres devices table exists; stub JSON is now *generated* from it; ids are UUIDv7

**What:** The "no Postgres devices table" gap is closed on the database side. `public.devices`
now carries `organization_id`/`team_id`/`visibility`; secrets live in
`public.device_credentials` (SHA-256 only); `public.nats_device_profiles` is a view returning
exactly the fields `services/parser` (`DEVICE_PROFILES`) and `services/nats-auth` / `upload`
(`STUB_IDENTITIES`) read, with every id as a 32-hex subject token. `apps/api/scripts/
export-nats-stubs.ts` regenerates `infra/nats-auth-dev/{device-profiles,identities}.json` from
that view plus Better Auth's `member`/`team_member`, replacing the hand-written fixtures (the
`aaaa…`/`1111…` entries are gone; `grants_test.go` writes its own fixtures and is unaffected).
Better Auth now generates UUIDv7 ids (`Bun.randomUUIDv7()`), and `/api/nats/connect` signs
`sub`/org as `subjectToken(...)` (dashes stripped) instead of the raw id.

**Why:** PROMPT.md §2 already required `{org}`/`{team}`/`{device}` to be UUIDv7 as 32 hex;
Better Auth's default ids (32-char nanoid-style) only *looked* compatible. Generating the stubs
keeps the running stack honest until the Go services query Postgres directly.

**Still open:** `services/parser/internal/devices.go` and `services/nats-auth/internal/
identity.go` still read JSON files -- the swap is now a `SELECT … FROM nats_device_profiles`
(cache 60s) behind their existing interfaces. The device-sim device was re-registered with a
fresh UUIDv7 id (`apps/api/scripts/seed-devices.ts`); its old `2222…` id no longer exists.

**Where:** `apps/api/src/db/schema.ts`, `apps/api/drizzle/registry/0002_tenancy_catalog_groups.sql`,
`apps/api/scripts/{seed-devices,export-nats-stubs}.ts`, `apps/api/src/lib/auth.ts`,
`apps/api/src/routes/nats.ts`, `infra/nats-auth-dev/*.json`.

## 2026-11-13 — parser, nats-auth and upload read identities from Postgres

**What:** New module `packages/go-infra/postgres` (pgx v5): `DeviceProfile` (parser),
`DeviceSecret` (nats-auth device logins, upload's bearer check) and `Membership` (nats-auth
member/orgadmin JWTs), each a primary-key query against apps/api's `public.devices`,
`public.device_credentials`, `auth.member`/`auth.team_member`, cached 60s per key (misses
included) per §8. All three services use it when `DATABASE_URL` is set — compose now sets it — and
fall back to the old `DEVICE_PROFILES`/`STUB_IDENTITIES` files otherwise. `nats-auth`'s resolver
was split into token/JWT logic (`TokenResolver`, unchanged behavior) over a `Directory` interface
with JSON and Postgres implementations.

**Why:** Closes the "no Postgres devices table" gap end to end (the table landed in the previous
entry; this points the services at it). `export-nats-stubs.ts` is now only needed for
database-less setups.

**Still open:** `zp1_` share tokens have no table, so the Postgres directory denies every one;
the Better Auth public key is still a PEM file rather than apps/api's JWKS. `grants_test.go`
forces `DATABASE_URL=` for its spawned callouts so it keeps testing its own fixtures (43/43
pass after the refactor).

**Where:** `packages/go-infra/postgres/`, `services/nats-auth/{main.go,internal/identity.go,
grants_test.go,Dockerfile}`, `services/parser/{main.go,internal/devices.go,Dockerfile}`,
`services/input/upload/{main.go,internal/devices.go,Dockerfile}`, `infra/docker/docker-compose.yaml`.

## 2026-11-13 — DATA subject gains `{vis}`; outputs are transport-configured; HTTP adapter requires device tokens

**What:**
- `services/parser` publishes DATA to `telemetry.data.{org}.{team}.{vis}.{device}` (was
  `…{org}.{team}.{device}`). The DATA stream already captured `telemetry.data.>`, so no stream
  change; `services/output/data-influxdb3` was the only DATA consumer.
- `services/output/data-influxdb3` no longer reads INFLUXDB_* env vars. It runs
  `packages/go-integration`'s Manager over apps/api's `transport.services` rows of type
  `output.influxdb3`: one adapter per row, each with its own InfluxDB client (token decrypted via
  `packages/go-infra/secrets`), its own durable consumer `out-influxdb3-{service}` filtered to the
  subjects its integration-profile sources allow (own org: `telemetry.data.{org}.>`; another
  org: `telemetry.data.{org}.*.p.>`), and `workers` goroutines (fetch batch → one write → ack/nak).
  Adapters restart when the service/config row or their filters change. Points gain `org`/`team`
  tags. The legacy shared consumer `out-influxdb3` is deleted on startup.
- `services/input/http` requires `Authorization: Bearer zd1_{device}_{secret}` matching the URL's
  device and org (checked via `packages/go-infra/postgres`); it previously accepted anonymous
  ingest for any org/device.

**Why:** [Decision register](/docs/engineering/decisions/) D1 (the `{vis}` token makes "another org's public data only"
expressible as a subject filter/permission) and D2 (InfluxDB targets as per-tenant output services).
The HTTP adapter gap was found while building an end-to-end test path.

**Verified:** a WS101 frame POSTed to the HTTP adapter with a token issued from the admin console
landed in `iot_sensors.sensor_data` with `org`/`team` tags; anonymous and wrong-device requests got
401; editing the service's token in the console restarted only that adapter.

**Still open:** the `outputs` NATS user still has `$JS.API.>`, so the D1 *server-side* boundary
(a NATS identity per output service, minted by nats-auth) is not in place yet -- routing is
enforced by the adapter. `pub.{dashboard}.{widget}` unchanged (no-op).

**Where:** `services/parser/internal/publish.go`, `services/output/data-influxdb3/`,
`packages/go-integration/`, `packages/go-infra/secrets/`, `services/input/http/`,
`infra/docker/docker-compose.yaml`.

## 2026-11-13 — Per-service NATS identities (the D1 server-side boundary)

**What:** Every transport service has its own NATS identity (`transport.service_credentials`,
issued by apps/api with the service, rotatable from the admin console). Token
`zs1_{service}_{secret}`; services/nats-auth verifies it via `packages/go-infra/postgres`
(`ServiceIdentity`, cached 60s) and mints a user JWT with **explicit** permissions
(`internal.ServicePermissions`): per granted source org, a single durable consumer
`out-{service}-{org}` creatable only with that org's filter — own org `telemetry.data.{org}.>`,
another org `telemetry.data.{org}.*.p.>` — plus INFO/MSG.NEXT/ACK on that consumer and a private
inbox prefix `_INBOX_{service}`. `services/output/data-influxdb3` adapters connect with sentinel
creds + their token and create one single-`FilterSubject` consumer per grant (NATS puts the filter
in the CREATE subject, so the server checks it). On every start each adapter runs a **canary**:
creating a consumer on `telemetry.data.>` must be refused, otherwise it refuses to run.

**Why the plain signing key:** the four scoped role keys carry fixed templates and can't express
per-service subjects. Such JWTs must be signed by the APP account's plain signing key, which
`01-bootstrap-auth.sh` (fixed, never modified) creates but doesn't export.
`infra/docker/nats-bootstrap/entrypoint.sh` now exports it to `out/sk-service.nk` (0600; also on
already-bootstrapped volumes); nats-auth reads it as `SK_SERVICE` (optional — without it every
`zs1_` login is denied). This key can sign any APP-account permission, so it is exactly as
sensitive as the existing service creds — only nats-auth mounts it.

**Verified:** nats-auth logs `grant service svc:…`; the canary's attempt was refused by the server
("Permissions Violation for Publish to $JS.API.CONSUMER.CREATE.DATA.out-…-canary.telemetry.data.>");
a WS101 frame still reached InfluxDB (fetch/ack work under the narrow JWT); `grants_test.go` 43/43.

**Known edge:** nats-auth caches a service's grants 60s, so right after a new cross-org source is
added, the restarted adapter's new consumer can be refused once; the manager retries on its next
30s cycle.

**Where:** `apps/api/src/db/transport/schema.ts`, `apps/api/src/transport/credentials.ts`,
`apps/api/src/routes/admin-integrations.ts`, `packages/go-infra/postgres`, `services/nats-auth/`,
`packages/go-integration/{routes,identity}.go`, `services/output/data-influxdb3/`,
`infra/docker/nats-bootstrap/entrypoint.sh`, `infra/docker/docker-compose.yaml`.

## 2026-11-13 — MQTT pipeline parallel-run tap; parser honors the frame's provider

**What:** `services/input/mqtt` can publish every decoded frame raw to JetStream
`ingest.{org}.{device}` (`NATS_INGEST=true`, as the `adapters` user) alongside its unchanged
direct InfluxDB write; Nats-Msg-Id is derived from the frame (device, port, timestamp, payload) so
MQTT redeliveries dedup. Its registry client now reads each device's `organization_id`.
`services/parser` uses the envelope's `provider` when set (so migrated points keep
`chirpstackv4`/`everynet`/`custom` tags) and decodes `provider: custom` frames as JSON via
`registry.ParseCustom` (direct-MQTT devices such as KS3000 WiFi).

**Why:** [Decision register](/docs/engineering/decisions/) D5 — the campus sensors must move onto NATS without a gap; the
parallel run plus `apps/api/scripts/compare-pipelines.ts` is the evidence for switching the direct
write off.

**Side effect:** the HTTP adapter's envelopes say `provider: http`, so its points are now tagged
`provider=http` instead of the device profile's provider.

**Where:** `services/input/mqtt/internal/{ingest,registry,decode}.go`, `services/input/mqtt/cmd/mqtt/main.go`,
`services/input/mqtt/Dockerfile`, `services/parser/internal/{decode,consumer}.go`,
`infra/docker/docker-compose.yaml` (off by default).

## 2026-11-13 — nats-auth verifies member JWTs via apps/api's JWKS; device GAPS endpoint

**What:**
- apps/api signs browser NATS JWTs with a `kid` header = the RFC 7638 thumbprint of its Ed25519
  key, and `/api/.well-known/jwks.json` publishes that key under the same kid (503 JSON when the
  key isn't configured, instead of a crash). services/nats-auth selects the verification key by
  kid from `BETTER_AUTH_JWKS_URL` (cached 10 min, unknown kid -> at most one refetch per 30s,
  Ed25519 only), falling back to the `BETTER_AUTH_PUBKEY` PEM when the API is unreachable; the
  issuer is `BETTER_AUTH_ISSUER` (default still the historical stub `https://app.zc8.test`).
  Key rotation = publish both keys in the JWKS, switch signing — no nats-auth redeploy.
- `GET /api/devices/:device/gaps` returns KV GAPS `{org}.{device}` (apps/api connects to NATS as
  the `api` user: `NATS_URL`, `NATS_API_CREDS`). Auth: the device's own `zd1_` token, or a
  registry-app user of the owning org. `tools/device-sim --upload --gaps-url …` now backfills what
  the API reports missing instead of trusting its local drop list (closes the gap noted for §7).
- `infra/docker/nats-bootstrap/entrypoint.sh` writes `out/api-bun.creds` (owner uid 1000, 0400)
  for the non-root api container — not world-readable like the sentinel copy, since the api user
  carries real permissions.

**Verified:** `grants_test.go` 43/43 after the resolver refactor; JWKS kid selection/rotation unit
test; GAPS endpoint read KV through NATS from the api container (device token 200, anonymous 401,
wrong secret / other device 404).

**Where:** `apps/api/src/routes/{nats,devices}.ts`, `apps/api/src/lib/nats.ts`,
`services/nats-auth/{main.go,internal/jwks.go,internal/identity.go}`, `tools/device-sim/main.go`,
`infra/docker/nats-bootstrap/entrypoint.sh`, `infra/docker/docker-compose.yaml`.

## 2026-11-13 — `zp1_` share tokens from Postgres; parser `pub.{dashboard}.{widget}` fan-out

**What:**
- `dashboard_shares` (apps/api `dashboards` schema): sha256 of a 48-hex token, optional expiry,
  revocation. Org admins create/list/revoke links in the displays app; creating one makes the
  dashboard `public`. The raw token is shown once (`/s/{token}`).
- nats-auth's `PostgresDirectory.Share` resolves `zp1_{token}` via `packages/go-infra/postgres`
  (`Directory.Share`, cached 60s like the other identities) — valid only while the share is not
  revoked/expired and the dashboard is still public. Replaces the always-deny stub.
- `services/parser` fans every decoded (non-backfill) point out to `pub.{dashboard}.{widget}` for
  each public dashboard series widget bound to that device's sensor type (`Directory.PublicBindings`,
  a lateral jsonb query over dashboard specs, cached). The heartbeat logs the published count.
- `GET /api/shares/:token[/series|/cipa/:system/painel|/nats]` serves the public viewer
  (apps/web `/s/$token`): spec, series and CIPA panel only for what the spec contains; `/nats`
  hands out the sentinel creds + `zp1_` token so the browser subscribes to `pub.{dashboard}.>`.

**Verified:** parser logged `public dashboard points published: 2 (+2)` with device-sim;
`TestShareToken` (valid + revoked); share spec 200, widget out of range 404, CIPA system not in
the spec 404, bad token 404, revoke → 404.

**Where:** `apps/api/src/{db/dashboards/schema.ts,displays/{shares,series}.ts,routes/{shares,admin-displays}.ts}`,
`packages/go-infra/postgres/directory.go`, `services/nats-auth/internal/identity.go`,
`services/parser/{main.go,internal/publish.go}`, `apps/web/src/{routes/s.$token.tsx,lib/shares.ts,features/displays/{DashboardView,DisplaysAdmin}.tsx}`.

## 2026-11-13 — D18: DATA subject `telemetry.data.*` → `data.*`

**What:** the decoded-data subject is now `data.{org}.{team}.{vis}.{device}`, so every subject
prefix is one token. This is the first edit to the reference scripts (`03-streams.sh`: DATA
subjects `data.>`; `01-bootstrap-auth.sh`: the parser user publishes `data.>` instead of
`telemetry.>`), made on an explicit decision ([Decision register](/docs/engineering/decisions/) D18). Code: parser
publish subject, `packages/go-integration` grant filters, nats-auth `ServicePermissions` consumer
filters (+ test), data-influxdb3's boundary canary, go-proto docs.

**Migration of an existing stack** (both idempotent, run on every `compose up`):
`infra/docker/nats-init/entrypoint.sh` edits the DATA stream's subjects when they still say
`telemetry.data.` (matched by prefix — `nats … --json` escapes `>` as `>`);
`infra/docker/nats-bootstrap/entrypoint.sh` re-issues the parser user with `data.>` and rewrites
`parser.creds` (user JWTs live only in creds files; restart the parsers). Old messages keep their
subjects and age out with DATA's 72h limit.

**Verified:** both migrations applied once and were no-ops on re-run; 3 frames through the HTTP
adapter landed on `data.{org}.{team}.t.{device}`; the per-org output consumer (filter
`data.{org}.>`) acked them all (0 pending); the service-identity canary on `data.>` is still
refused; `go test` nats-auth internal passes.

**Where:** `infra/nats/reference/{01-bootstrap-auth,03-streams}.sh`,
`infra/docker/{nats-init,nats-bootstrap}/entrypoint.sh`, `services/parser/internal/publish.go`,
`packages/go-integration/{routes,routes_db_test}.go`, `services/nats-auth/internal/identity{,_test}.go`,
`services/output/data-influxdb3/internal/adapter.go`, `packages/go-proto/envelopes.go`.

## D34 — display agents (2026-11-16)

**What:** new callout role `display` (token `zk1_{display}_{secret}`, the token a paired TV
already holds) with explicit per-display permissions signed by SK_SERVICE: pub
`dsp.{org}.{display}.hb|evt`, `dspapi.{org}.{display}.>`; sub `dcmd.{org}.{display}`,
`dsp.{org}.{display}.state`, `_INBOX_dsp{display}.>`; one reply per received request. The `api`
user gains pub `dcmd.>,dsp.*.*.state` and sub `dsp.*.*.hb,dsp.*.*.evt,dspapi.>`.
**Why:** remote reload / screen power / screenshots / health for TVs without a new transport
(DECISIONS.md D34). `01-bootstrap-auth.sh` stays fixed: existing and new volumes get the api-user
change from `migrate_api_d34` in `infra/docker/nats-bootstrap/entrypoint.sh` (re-issues api.creds;
restart apps/api). For a Helm/k8s operator: `nsc edit user --account APP --name api --allow-pub
'dcmd.>,dsp.*.*.state' --allow-sub 'dsp.*.*.hb,dsp.*.*.evt,dspapi.>'`, regenerate api.creds.
**Where:** `services/nats-auth/{main.go,internal/identity{,_test}.go}`,
`packages/go-infra/postgres/directory.go` (`DisplaySecret`), `apps/api/src/displays/agent.ts`,
`tools/kiozc-agent`.

## D33 — dispatcher records outcomes (2026-11-16)

**What:** with `DATABASE_URL`, `services/dispatcher` updates `public.commands` (acked / failed /
attempts) from each CommandAck. **Why:** the API never learned whether a NATS device executed a
command. **Where:** `services/dispatcher/{main.go,internal/dispatch.go}`.


## D46 — KV LAST merges per sensor type; apps/api reads LAST and DATA (2026-11-19)

**What:** (1) the parser no longer replaces a device's LAST entry with its newest message: it
merges per sensor type, the newer reading winning (`proto.LastState.Merge`), and the state gains
`times` (sensor type → reading time; absent in older entries, whose records count as of
`timestamp`). (2) apps/api keeps an in-memory mirror of LAST for the devices it is asked about
(direct get the first time, then one watch over those keys) and serves `latestValues` from it,
reading InfluxDB only for devices LAST doesn't have or has stale. (3) apps/api's job leader runs
an **ordered consumer on DATA** filtered to the rolled-up meters (`data.{org}.*.*.{device}`) to
recompute the daily rollups of days that received late or backfilled readings. (4) apps/web's
Energy/Water Centers subscribe to the same `rt.*` subjects as the sensor map and refetch their
live part when one of their meters reports (throttled to 15 s).
**Why:** a Kron KS3000 over LoRa sends a selected set of measurements per uplink, so a
replace-on-write LAST lost every type the newest uplink didn't carry; live cards were a 6-hour
InfluxDB read per minute; late data waited for a fixed nightly recheck (DECISIONS.md D46).
**Permissions:** none changed -- the ordered consumer needs no acks, and the api user already has
`$JS.API.>` and `_INBOX.>`; browsers use their existing member/orgadmin grants.
**Not yet effective in production:** IMT's meters still bypass NATS (D5 cutover pending); until
then LAST/DATA have nothing for them and everything falls back to InfluxDB as before.
**Where:** `packages/go-proto/{envelopes,last,last_test}.go`, `services/parser/internal/kv.go`,
`apps/api/src/live/last.ts`, `apps/api/src/energy/overview.ts` (`latestValues`),
`apps/api/src/rollups/late.ts`, `apps/web/src/lib/live-pulse.ts`.

## D46 (cont.) — services/input/lns publishes ChirpStack uplinks straight to NATS (2026-11-19)

**What:** `LNS_FORWARD=nats` makes `services/input/lns` publish each registered device's uplink
(payload bytes, fPort, time, provider `chirpstackv4`) to JetStream `ingest.{org}.{device}` as the
`adapters` user, with the same Nats-Msg-Id scheme as the MQTT tap -- instead of republishing the
raw event to the infra broker (`mqtt`, still the default when `INFRA_CONFIG_FILE` is set). The
local compose runs it that way against the real network server (networkserver2), with no
broker-side session and `INFRA_CONFIG_FILE` cleared, so a local stack only ever *listens* to
ChirpStack and never duplicates uplinks into production. `nats-bootstrap` writes
`out/adapters-lns.creds` (uid 10001, 0400) for the lns image, same pattern as `api-bun.creds`.
**Verified 2026-11-19 (local compose, real uplinks):** lns `up=15 forwarded=7` in its first
minute, `[ingest] published=7 failed=0`; the parser decoded them; KV LAST held 7 fresh IMT
devices, all with per-type `times` (energy, water, weather); the IMT output service wrote the NATS
path to the separate local database `iot_sensors_nats` (D5 rule); apps/api served `latestValues`
from its LAST mirror and the Energy page refetched its live part on `rt.*` pushes.
**Where:** `services/input/lns/{cmd/lns/main.go,internal/{runner,ingest,ingest_test}.go,Dockerfile}`,
`infra/docker/{docker-compose.yaml,nats-bootstrap/entrypoint.sh}`.

## D48 — replica bus, single-node installs, per-install browser key (2026-11-19)

**What:** (1) the `api` user gains pub/sub `api.>` -- apps/api replicas share live state over it
(`apps/api/src/lib/bus.ts`); `01-bootstrap-auth.sh` grants it on new installs, `migrate_api_d48`
on existing volumes (re-issues api.creds; restart apps/api). Fresh bootstraps now also run
`migrate_api_d36` (they only ran d34 before). (2) `03-streams.sh` takes `STREAM_REPLICAS` (default 3);
`infra/nats/nats-single.conf` is nats.conf without the cluster -- the single-node install
(`deploy/node`) runs streams at 1 replica. (3) nats-bootstrap generates `out/browser-signing.pem`
(Ed25519, uid 1000) once per install: apps/api signs browsers' NATS JWTs with it and nats-auth
verifies them through the API's JWKS -- installs no longer depend on the committed dev fixture.
(4) The NATS JWT issuer is the platform's public address (`PUBLIC_URL`) on both sides
(apps/api `NATS_JWT_ISSUER`, nats-auth `BETTER_AUTH_ISSUER`), no longer the `https://app.zc8.test` stub.
(5) `services/output/push` (webhooks + MQTT outputs) connects as each output service's own
identity, exactly like data-influxdb3 -- no new permissions.
**Where:** `infra/nats/reference/{01-bootstrap-auth,03-streams}.sh`, `infra/docker/nats-bootstrap/`,
`infra/nats/nats-single.conf`, `apps/api/src/{lib/bus.ts,weblab/hub.ts,routes/nats.ts}`,
`services/output/push`, `deploy/node/compose.yaml`.

## D71 — apps/api relays video gateways' camera readings into INGEST (2026-12-02)

**What:** the `api` user gains publish `ingest.>`. A video gateway's agent (services/zctv-agent) runs on
the cameras' network with only an HTTPS gateway token, no NATS identity; it checks each camera/recorder it
carries every minute (RTSP answer) and forwards the device's own event bodies, posting them to
`POST /api/tv/agent/readings`. apps/api accepts only devices that gateway watches and publishes each one
to `ingest.{org}.{device}` (JetStream, `Nats-Msg-Id` = device + hash of time and body, provider `video`);
the parser decodes it with the model's decoder (`packages/go-parse/devices/intelbras`: `reachable`,
`video_motion`, `video_blind`). Giving every gateway agent a NATS identity was the alternative: one more
credential kind per gateway, outbound NATS from campus networks, and auth-callout grants -- for about one
message per camera per minute. `01-bootstrap-auth.sh` grants it on new installs, `migrate_api_d71` on
existing volumes (re-issues api.creds; restart apps/api). A Kubernetes NATS built from the runbook needs
the same edit: `nsc edit user --account APP --name api --allow-pub 'ingest.>'`, then the api creds
re-issued into the API's Secret.
**Verified 2026-12-02 (local compose, a real Intelbras VIP-1130-B):** the agent's check reached the parser
through apps/api (`zc8_parser_records_total{model="vip1130"}` rising once a minute), no write errors in the
output service.
**Where:** `infra/nats/reference/01-bootstrap-auth.sh`, `infra/docker/nats-bootstrap/entrypoint.sh`,
`apps/api/src/{media/readings.ts,media/gateways.ts,routes/media.ts}`, `services/zctv-agent/watch.go`,
`packages/go-parse/devices/intelbras`.

## D74 — zctv-agent (video gateways) on NATS (2026-12-03)

**What:** the gateway agent (services/media-agent, renamed **zctv-agent**; the TV player formerly called
zctv-agent is now **kiozc-agent**) gets a NATS identity, revising D71's "no NATS identity" choice now that
it needs more than readings: heartbeat/presence, config pushes, and commands -- above all reading and
finding cameras *on the agent's own network* (the API usually can't reach campus cameras from Kubernetes).
services/nats-auth resolves the existing gateway token `ztv1_{gw}_{secret}` (media.gateways.token_hash,
`enabled`) to role `zctv`, signed with the APP plain key like displays, with explicit permissions:
publish `zctv.{gw}.hb`, `zctv.{gw}.rd`, `zctvapi.{gw}.>`; subscribe `zcmd.{gw}`, `zctv.{gw}.config`,
`_INBOX_zctv{gw}.>`; one response per request; 1 h JWT (a rotated or disabled token's session ends within
the hour). The `api` user gains publish `zcmd.>,zctv.*.config` and subscribe `zctv.*.hb,zctv.*.rd,zctvapi.>`
(`01-bootstrap-auth.sh` on new installs, `migrate_api_d74` on existing volumes -- re-issues api.creds,
restart apps/api). No stream changes: all core NATS; readings still enter JetStream through apps/api
(`ingest.>`, D71). The HTTPS sync/readings endpoints stay as the agent's fallback.
**Pending (Kubernetes, with D71's):** a Kubernetes NATS built from the runbook needs
`nsc edit user --account APP --name api --allow-pub 'zcmd.>,zctv.*.config' --allow-sub 'zctv.*.hb,zctv.*.rd,zctvapi.>'`
(plus D71's `--allow-pub 'ingest.>'`), then the api creds re-issued into the API's Secret; and the
nats-auth image rebuilt.
**Verified 2026-12-03 (local compose):** nats-auth granted `zctv:{gw}`; config arrived over NATS; heartbeat set
`agent_state = online`; `status`, `probe` (a real Intelbras VIP-1230-D-G3, read by the agent, wrong password
reported as `auth`) and `discover` answered; camera readings kept reaching the parser over `zctv.{gw}.rd`.
**Where:** `services/nats-auth/internal/identity.go` (`RoleZctv`, `ZctvPermissions`, `TestResolveZctv`),
`services/nats-auth/main.go`, `packages/go-infra/postgres/directory.go` (`VideoGatewaySecret`),
`infra/nats/reference/01-bootstrap-auth.sh`, `infra/docker/nats-bootstrap/entrypoint.sh`,
`apps/api/src/media/agent.ts`, `services/zctv-agent/{nats.go,probe.go,discover.go}`.

## D75 — new token prefixes and table names in nats-auth (2026-12-03)

**What:** services/nats-auth also resolves `zk1_` (kiosk players, was `zk1_`) and `ztv1_` (zctv-agents, was
`ztv1_`) to the same roles (`display`, `zctv`); the old prefixes keep working. Its Postgres lookups read the
renamed tables: `kiosk.players`, `kiosk.dashboards`, `kiosk.dashboard_shares`, `tv.agents`. No permission or
subject changes.
**Where:** `services/nats-auth/internal/identity.go` (`TestNewTokenPrefixes`), `packages/go-infra/postgres/directory.go`.

## D84 — managed sites: zc-agent sign-in, site subjects, data relay (2026-12-07)

**What:** a managed site's zc-agent gets a NATS identity. It connects with the zero-permission sentinel and the
token `zst1_{public NKey}_{its signature of this connection's nonce}`; services/nats-auth verifies the signature
against the auth request's `client_info.nonce`, finds the site in `sites.sites.public_key` (not cached: a disabled
site can't sign in again at once) and grants role `site`, signed with the APP plain key, explicit permissions:
publish `site.{id}.hb`, `site.{id}.evt`, `siteapi.{id}.>`, `data.{org}.>` (the relay); subscribe `scmd.{id}`,
`site.{id}.cfg`, `_INBOX_site{id}.>`; one response per request; 10-minute JWT. The `api` user gains publish
`scmd.>,site.*.cfg` and subscribe `site.*.hb,site.*.evt,siteapi.>` (`01-bootstrap-auth.sh` on new installs,
`migrate_api_d84` on existing volumes -- re-issues api.creds, restart apps/api). Deviation from the D84 design:
no leaf nodes or JetStream sourcing -- the agent relays the site's DATA stream itself (durable consumer
`zc-agent-uplink` at the site, acked only after the SaaS's JetStream PubAck, `Nats-Msg-Id` kept), so the SaaS
NATS servers and streams don't change.
**Kubernetes:** runbook [NATS: agents and sites](/docs/production/kubernetes/nats-agents-sites/) (with D71's and D74's
grants), the api creds re-issued into `zc8-nats-keys`, and the release's nats-auth image.
**Verified 2026-12-07 (local compose, a stand-in site on this machine):** enrollment; nats-auth granted
`site:{id}`; heartbeat set the site online; a record published at the site was relayed and acked by the SaaS
DATA stream; queued commands (status, logs, restart) delivered and answered; a signed release applied end to
end and a broken one rolled back.
**Where:** `services/nats-auth/internal/identity.go` (`RoleSite`, `SitePermissions`, `ResolveSite`, `TestResolveSite`),
`services/nats-auth/main.go`, `packages/go-infra/postgres/directory.go` (`SiteByKey`),
`infra/nats/reference/01-bootstrap-auth.sh`, `infra/docker/nats-bootstrap/entrypoint.sh`,
`apps/api/src/sites/agent.ts`, `services/zc-agent/{main.go,relay.go}`.

## D85 — legacy pipelines deleted (2026-12-07)

**What:** the direct MQTT → InfluxDB writer (`services/input/mqtt`, its D5 tap included) and the ZC2X CAN pipeline
(`services/input/nats`, `services/output/influxdb3`) are deleted; `services/input/lns` forwards uplinks only into
JetStream `ingest.{org}.{device}` (`LNS_FORWARD` defaults to `nats`; its MQTT-forward mode is gone). No subject,
stream or permission changes: the entries above that mention those services are history.
**Open:** the web's live CAN view and Race read `zc2x.js.telemetry.>` / the `zc2x` database, which nothing feeds now.
**Where:** `go.work`, `infra/docker/docker-compose.yaml`, `services/input/lns/cmd/lns/main.go`, `.github/workflows/ci.yaml`.

## D89 — the lake writer; Modbus channels resolved by the parser (2026-12-08)

**What:** `services/output/lake` is one more output on `DATA`: durable consumer `out-lake`, filter `data.>`, user
`outputs` (no permission change). Since D85, the parser published Modbus readings (UC100/UC300) with an empty
`sensor_type`: the channel → sensor lookup lived in the deleted MQTT writer. The parser now resolves the channel from
the registry (`device_buses` + `modbus_channels` → the sensor's type and id, in the device profile, cached 60 s) and
drops what it can't name (`zc8_parser_unresolved_channels_total{kind=modbus|io}`). UC300 IO channels have no registry
mapping yet and are dropped. The lake's maintenance deletes rows with an empty `sensor_type`.
**Where:** `packages/go-infra/postgres/directory.go`, `services/parser/internal/decode.go`, `services/output/lake`.

## D95 — exact site relay; a site may direct-get its own data (2026-12-09)

**What:** the zc-agent relay (D84) relied on the SaaS DATA stream's duplicate window (30 s) to drop resends. A record
the SaaS stored whose ack was lost, or one left unacked at the site by a crash, came back after that window and was
stored twice (the lake has no per-record deduplication; InfluxDB overwrites). Failed records were also nak'd and
overtaken by newer ones. Now: strict order (retry in place; on start the consumer `zc-agent-uplink` is deleted and
recreated from its ack floor, everything up to the old delivered sequence counts as maybe sent), headers
`Zc8-Site-Stream` (the site stream's creation time) and `Zc8-Site-Seq`, and a maybe-sent record is checked with a
direct get of the SaaS's last message on that device's subject. **Permission change:** `SitePermissions` adds publish
on `$JS.API.DIRECT.GET.DATA.data.{org}.>` -- a site reads back only its own org's subjects. The lake writer itself
was already safe against its own redeliveries (`zc8.data-seq` on the table).
**Where:** `services/zc-agent/relay.go` (+ `relay_test.go`: `TestRelayResendIsExact` against two throwaway servers;
fails with 24 of 20 records without the check), `services/nats-auth/internal/identity.go`.

## D97 — live points for paired kiosk players (2026-12-09)

**What:** only share links (`zp1_`) received live dashboard points; a paired player's pages (`/d/{screen}`) reloaded
every minute. Now the parser's `pub.{dashboard}.{widget}` fan-out also covers the dashboards paired players show
(their screens' own and their playlists'), and a player's `zk1_` login is granted `sub pub.{dashboard}.>` for exactly
those (read at login; the page reconnects when what it shows changes). The browser page logs in with the sentinel
creds and its own `zk1_` token (`GET /api/kiosk/me/live` gives the creds, the NATS address and the sensor map).
**Permission change:** `KioskPermissions(org, display, dashboards...)`; a failed lookup grants no `pub.*`.
**Where:** `packages/go-infra/postgres/directory.go` (`PlayerDashboards`, `PublicBindings`),
`services/nats-auth/internal/identity.go`, `apps/api/src/routes/kiosk.ts`, `apps/web/src/lib/kiosk.ts`, `PlayerPage.tsx`.
