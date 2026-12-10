# Deploying zc8

The public, step-by-step version of this is the docs app (`apps/docs`, served at `{PUBLIC_URL}/docs`, D67).

The same images run everywhere (DECISIONS.md D48); only how many and where changes.

| Where | What | Scale |
|---|---|---|
| **One machine**: Raspberry Pi 4/5 (arm64), a VM, a lab server | `deploy/node`: Docker Compose, one `.env` | one replica of everything; the Go pipeline in one container (`services/edge`) |
| **Kubernetes** | `deploy/helm/zc8`: one Deployment per service | each service on its own: API by CPU, parser by JetStream backlog (KEDA), outputs/adapters by replicas |
| **Development** | `infra/docker/docker-compose.yaml` (+ `bun run dev`, `pnpm dev`) | the full NATS cluster, every service separately |

## What the environment holds (DECISIONS.md D61)

Only what reaches the database: **`DATABASE_URL`** and **`SECRETS_KEY`** (it decrypts the secrets
stored there, so it never lives in the database itself). Everything else is set in the UI:

| Where | What |
|---|---|
| `/admin` > **Settings** (platform admins) | public URL, SMTP, the default Google Maps key, NATS addresses and keys, Prometheus URL, DJI Pilot 2, OCPP URL, TURN/ICE servers, Stripe |
| `/{org}/admin` > **Sign-in & keys** (org owners/admins) | the org's own Microsoft Entra ID / Google / OIDC sign-in, whether email + password stays on, SSO required, auto-join by email domain; the org's own Google Maps key |
| `/{org}/admin` > **Integrations** | the org's InfluxDB (read/write), MQTT, webhooks, network servers (ChirpStack, ThingPark), video gateways |

**First start with an empty database**: the API prints `[setup] ... setup code XXXX-XXXX-XXXX` in its
log. Open `{PUBLIC_URL}/setup`, enter the code and create the platform admin (or, unattended,
`ZC8_ADMIN_EMAIL`/`ZC8_ADMIN_PASSWORD` once). Better Auth's signing secret is generated and kept
encrypted in the database. An existing install moves its `.env` into the database with
`bun scripts/import-env-settings.ts` (apps/api; prints the keys it copied, never values), then drops
those variables. Old variables still work as fallbacks until then; `EMAIL_HOST=` (set, empty) turns
mail off for one process whatever the database says.

## One machine (Raspberry Pi / VM)

```sh
cd deploy/node
cp .env.example .env      # passwords, secrets, PUBLIC_URL, first admin
docker compose up -d      # builds the images the first time (or set ZC8_REGISTRY/ZC8_VERSION to pull)
```

On first start: NATS keys and the browser signing key are generated, streams are created (1 replica),
the API applies every migration + row-level security and creates the platform admin from
`ZC8_ADMIN_EMAIL`/`ZC8_ADMIN_PASSWORD`. Open `PUBLIC_URL`, sign in, create the organization in `/admin`.

## Going live on a real domain

Nothing in the code changes -- only DNS and two values:

1. DNS: `zc8.example.edu.br` -> this machine (or the k8s ingress).
2. `PUBLIC_URL=https://zc8.example.edu.br` and `SITE_ADDRESS=zc8.example.edu.br` (node) /
   `publicUrl` + `ingress.host` (helm).
3. Ports 80 and 443 reachable (Let's Encrypt). Caddy (node) or cert-manager (k8s) gets the certificate.

Everything follows from `PUBLIC_URL`: Better Auth's base URL and trusted origins, Secure cookies,
e-mail links, the NATS JWT issuer (API and nats-auth), and browsers' NATS at `wss://{host}/nats`.
The web image finds the API on its own origin (`/api`), so one image serves any domain.

## Kubernetes

```sh
REGISTRY=ghcr.io/zc8-io VERSION=1.0.0 docker buildx bake -f docker-bake.hcl --push release
helm upgrade --install zc8 deploy/helm/zc8 -f my-values.yaml
```

The cluster provides NATS (official chart, 3 nodes, JetStream; users/streams from
`infra/nats/reference`, keys as the `zc8-nats-keys` Secret), Postgres and InfluxDB 3. The chart runs
migrations as a pre-upgrade Job, the API behind an HPA (stateless: replicas share live state over
NATS `api.>`), the parser behind a KEDA ScaledObject on the INGEST backlog, and one ingress serving
`/`, `/api` and `/nats` on one host.

## Images

`docker buildx bake -f docker-bake.hcl` builds every image (`api`, `web`, `edge`, one per Go service,
`nats-bootstrap`); the `release` group builds linux/amd64 + linux/arm64 and pushes. Go services
cross-compile (no emulation).

## Integrating other platforms (no lock-in)

- **In**: devices over MQTT (ChirpStack via `lns`, other brokers via input services), HTTP POST
  (`http-adapter`, device tokens), NATS (device tokens), SD-card upload.
- **Out**: InfluxDB, webhooks (HMAC-signed JSON batches) and MQTT (`services/output/push`),
  configured per org in Administration > Integrations and routed by integration profiles.
- **API**: org API keys (Administration > API keys) for `/api/v1` -- devices, latest values,
  history, live readings over Server-Sent Events, commands and their status.

## Monitoring (DECISIONS.md D52)

Every service exposes Prometheus metrics: apps/api at `:3333/metrics`, each Go service at `:9464/metrics`
(with `/healthz` and `/readyz`). None of these are routed by the edge or the ingress.

- **One machine** (`deploy/node`): `docker compose --profile observability up -d` adds VictoriaMetrics
  (scrape config `deploy/node/observability/scrape.yml`) and the NATS exporter; the API reads it for
  /admin > Platform health.
- **Kubernetes** (`deploy/helm/zc8`) with kube-prometheus-stack: install it with
  `deploy/helm/kps/values.yaml` (release `kps`, namespace `monitoring`; the reference cluster already
  has it), set `monitoring.podMonitors`, `monitoring.rules`, `monitoring.dashboards` to `true`, and
  put `http://kps-prometheus.monitoring.svc:9090` in /admin > Settings > Monitoring. Alert rules and
  the Grafana dashboard live in `deploy/helm/zc8/files/`.

## Video gateways on Kubernetes (MediaMTX, D32/D61)

One entry per gateway in `media.gateways` (values.yaml) renders a MediaMTX + zctv-agent Deployment
(`Recreate`, one replica: WebRTC is stateful UDP), a ClusterIP Service for WHEP/HLS behind the
Ingress, and a LoadBalancer Service for UDP/TCP 8189 + RTMP (or `hostNetwork: true` on bare metal).
Scale out by adding entries; zc8 spreads an org's cameras over its gateways and fails over between
them. Per gateway: create it in zc8 (Video gateways > Add, WHEP/HLS URLs = `whepHost`/`hlsHost`),
`kubectl create secret generic media-<name>-token --from-literal=token=ztv1_...`, add the entry,
`helm upgrade`. `files/mediamtx.yml` is a copy of `infra/mediamtx/mediamtx.yml` (change both).
- **Local dev** (`infra/docker`): `docker compose --profile observability up -d` -- Prometheus :9090,
  Grafana :3002.

## NATS as the MQTT broker for network servers (DECISIONS.md D53)

ThingPark connections publish to NATS's own MQTT listener with a password zc8 generates
(Administration › Integrations › the connection › zc8 MQTT). NATS needs, besides the operator settings:

- an `mqtt { port: 1883 }` block (TLS in front, or `tls { ... }` inside it; publish 8883 publicly);
- `default_sentinel: "<sentinel bearer JWT>"` so MQTT logins reach the auth callout -- nats-bootstrap
  writes it to `keys/sentinel.conf` (`infra/nats/*.conf` include it);
- the LNS stream and its `lns` consumer (`infra/nats/reference/03-streams.sh`);
- `NATS_MQTT_URL` on apps/api (e.g. `mqtts://nats.example.edu.br:8883`), shown in the connection's copy fields.

## ChirpStack per-application MQTT certificates (DECISIONS.md D53)

zc8 issues and renews each application's MQTT client certificate through the ChirpStack API and
connects with them over TLS. The ChirpStack server must be set up for it once:

Two different certificates are involved:

- **The broker's server certificate** (port 8883): any certificate for the broker's name -- e.g. the
  DigiCert one the server already has. zc8 checks it against the public roots.
- **The client CA ChirpStack signs per-application certificates with**: ChirpStack must hold its
  private key, so it can't be a DigiCert-issued server certificate. Create a small dedicated CA for
  MQTT clients only (it never needs public trust: only the broker checks client certificates):
  `openssl req -x509 -newkey rsa:4096 -nodes -days 3650 -keyout ca-key.pem -out ca.pem -subj "/CN=networkserver2 MQTT clients"`.

1. That client CA in `chirpstack.toml`:
   ```toml
   [integration.mqtt.client]
     ca_cert="/etc/chirpstack/certs/ca.pem"
     ca_key="/etc/chirpstack/certs/ca-key.pem"
     client_cert_lifetime="90days"
   ```
2. The broker (Mosquitto example) with a TLS listener requiring those certificates:
   ```
   listener 8883
   cafile /mosquitto/certs/ca.pem          # the client CA above: verifies the applications' certificates
   certfile /mosquitto/certs/server.pem    # the broker's own certificate (e.g. DigiCert, with its chain)
   keyfile /mosquitto/certs/server-key.pem
   require_certificate true
   use_identity_as_username true
   acl_file /mosquitto/config/acl      # contains: pattern read application/%u/#
   ```
   (keep the ACL entries ChirpStack and the gateways already use).
3. Close anonymous access on 1883, or bind it to the cluster network only.
4. In zc8: Administration › Integrations › the ChirpStack connection › MQTT: `mqtts://<broker>:8883`,
   "Per-application certificates", Save. Status per application appears below.

## Drones: DJI Pilot 2 (DECISIONS.md D54)

DJI Pilot 2 on the remote controller connects to zc8 as its third-party cloud. It needs three
things to reach, all from the controller's own network (campus Wi-Fi or 4G):

| What | Port | Set with |
|---|---|---|
| NATS's MQTT listener (telemetry) | 1883 (`tcp://`; Pilot 2 accepts only `tcp://` or `ws://`) | `DJI_MQTT_URL` on apps/api, e.g. `tcp://10.0.0.5:1883` |
| apps/api (pairing page `/dji`, route library) | the public address | `DJI_API_URL` on apps/api when the controller reaches the API at another address than `PUBLIC_URL` |
| A video gateway's RTMP listener (live video) | 1935 | Administration > Video gateways > **RTMP URL for drones**, e.g. `rtmp://10.0.0.5:1935` |

- **DJI license**: Pilot 2 refuses third-party clouds without a DJI Cloud API license. Create an app at
  developer.dji.com and set `DJI_APP_ID`, `DJI_APP_KEY`, `DJI_APP_LICENSE` on apps/api.
- **Live video**: Pilot 2 pushes RTMP to `pub/{camera}` on the gateway with a publish token minted per
  start (12 h); the gateway's zctv-agent checks it like any publish. MediaMTX has `rtmp: yes` on
  :1935 (`infra/mediamtx/mediamtx.yml`); open 1935/TCP to the controller's network (the
  LoadBalancer Service carries it in Kubernetes). Viewers watch through WebRTC/HLS as with cameras.
- **Route library**: routes drawn in Drones > Routes appear in Pilot 2 (Flight Route > Cloud) once
  the aircraft model's DJI codes are learned (upload one KMZ exported by Pilot 2).


## EV chargers: OCPP 1.6J (DECISIONS.md D60)

The CSMS is the `ocpp` service (image `services/input/ocpp`, port 8180, NATS user `adapters`,
`DATABASE_URL` = apps/api's database). Chargers connect to **`wss://{PUBLIC_URL host}/ocpp/{chargePointId}`**
(also `/ocpp16/`, `/ocpp16j/`), subprotocol `ocpp1.6`, Basic auth = the charge point id + the password
the xEV Charging app shows once when a manager adds the charger.

- **Edge (one machine)**: `infra/edge/Caddyfile` already routes `/ocpp/*` to `ocpp:8180` (streamed).
- **Kubernetes / Kong**: an HTTPRoute `PathPrefix /ocpp` (and `/ocpp16`, `/ocpp16j` if used) to the
  `ocpp` Service, `konghq.com/strip-path: "false"`, and read/write timeouts well above 60 s
  (`konghq.com/read-timeout` / `write-timeout`, e.g. 3600000). Don't put Kong's basic-auth plugin on it:
  the `Authorization` header must reach the CSMS. No sticky sessions needed (commands find the replica
  holding a charger through NATS `ocpp.cmd.{device}`).
- **TLS**: the charger must trust the certificate's root; older firmware may not know Let's Encrypt's.
- `OCPP_PUBLIC_URL` (apps/api, optional) overrides the address shown to managers.
- `OCPP_HEARTBEAT_SEC` (300), `OCPP_METER_INTERVAL_SEC` (60), `OCPP_MEASURANDS` (CSMS) -- what each
  charger is asked to send after it boots.
- Test without hardware: `go run ./services/input/ocpp/cmd/ocpp-sim -url ws://localhost/ocpp -id CP-1 -password ...`
