---
title: Local development
description: Run the whole platform on your machine with Docker Compose, the API and web app with hot reload.
---

Local development is **always Docker Compose**. The infrastructure and every Go service run in
containers exactly as in production; the two apps you change most (API and web) run on your machine
with hot reload, against that stack.

## 1. Prerequisites

| Tool | Version | Why |
| --- | --- | --- |
| Docker Desktop, or Docker Engine + Compose v2 | recent | the stack |
| Bun | 1.3 | runs the API, its scripts and tests |
| Node.js + pnpm | Node 22+, pnpm 11 | workspace install, web app, docs |
| Go | 1.26 | only to change or test the Go services |
| Git | — | |

On macOS give Docker at least **6 GB of memory**: three NATS nodes, InfluxDB and the Go services run
together.

## 2. Get the code and install

```bash
git clone <repository-url> zc8 && cd zc8
pnpm install                     # every workspace: apps/api, apps/web, apps/docs, packages/*
cp .env.example .env             # root: shared by Compose and `pnpm dev`
cp apps/api/.env.example apps/api/.env
```

In `apps/api/.env` set `DATABASE_URL` (next step) and a `SECRETS_KEY`:

```bash
openssl rand -base64 32          # paste as SECRETS_KEY; keep it: it decrypts the secrets stored in the database
```

For development, also set `MAIL_DISABLED=true` so no process sends real e-mail; links are printed in the
API log instead.

## One command

After steps 1–2, from the repository root:

```bash
pnpm dev
```

It starts the stack (adding the development PostgreSQL only if nothing listens on port 5432), runs the
migrations, then the API, web app and docs with hot reload. A stack that is already running is left as it
is. Options: `DEV_PROFILES="media observability" pnpm dev` adds Compose profiles, `DEV_BUILD=1 pnpm dev`
rebuilds the images after changing a Go service, `pnpm dev:apps` starts only the apps, `pnpm dev:down` stops
the stack and `pnpm dev:logs` follows its logs. Steps 3–6 below are what it does, one by one.

## 3. PostgreSQL

The stack's API reaches PostgreSQL 18 at port 5432 of your machine (database `iot`, user `iot`). If you
don't already run one there, start the one in the development Compose file:

```bash
cd infra/docker
docker compose --profile postgres up -d postgres    # PostgreSQL 18, data in the volume telemetry_postgres_data
```

`DATABASE_URL=postgres://iot:iot@localhost:5432/iot` in `apps/api/.env`; the containers reach the same
database as `host.docker.internal:5432`. Already have a Postgres on 5432? Use it with the same database
and user, or run this one on another port: `DEV_POSTGRES_PORT=5433` in `infra/docker/.env` (the containers
follow it) and the same port in `apps/api/.env`'s `DATABASE_URL`.

## 4. Start the stack

```bash
cd infra/docker
docker compose up -d --build                          # core (add --profile postgres if you use step 3's): NATS ×3, auth, parser, adapters, outputs, InfluxDB, edge, API, web
docker compose --profile media up -d                  # + cameras and drones: MediaMTX, RTMP ingest, zctv-agent
docker compose --profile observability up -d          # + Prometheus :9090, Grafana :3002
# opt-in as well: --profile tools (InfluxDB 3 Explorer :8888)
docker compose ps                                     # everything "running" / "healthy"
```

The first start generates the NATS operator, accounts and keys, and creates the JetStream streams.

## 5. Database schema

```bash
cd apps/api
bun scripts/migrate.ts           # every schema + row-level security; safe to re-run
```

## 6. Run the apps with hot reload

```bash
# terminal 1
cd apps/api && bun run dev       # http://localhost:3333, restarts on save
# terminal 2
cd apps/web && pnpm dev          # http://localhost:3000, hot module reload
# optional, terminal 3
cd apps/docs && pnpm dev         # http://localhost:4321/docs
```

Or all three at once: `pnpm dev:apps` (Turborepo runs each app's `dev`; `pnpm dev` also starts the stack).

The web dev server forwards `/api` and `/nats` to the local edge and `/docs` to the docs server, so `http://<your-LAN-IP>:3000` also
works from a phone on the same network.

## 7. First sign-in

On the first start with an empty database the API prints a line like
`[setup] ... setup code XXXX-XXXX-XXXX`. Open `http://localhost:3000/setup`, enter the code and create the
platform admin. Then create an organization in `/admin`.

## Development-only values

The development Compose file is not hardened, on purpose. These exist only there and must never reach a
production file:

- fixed passwords (`iot`/`iot` for PostgreSQL, Garage's development keys);
- the stub NATS identities (`infra/nats-auth-dev`) the auth service falls back to without a database;
- a fixed browser signing key (`ba-dev.priv.pem`);
- plain HTTP and `http://localhost` origins;
- `LEGACY_DATA_ORG` and the legacy CIPA database URL (data that predates multi-tenancy).

Production files (`deploy/node`, `deploy/helm/zc8`) generate or require their own secrets instead.

## Ports

| Port | Service |
| --- | --- |
| 80 | edge: web, `/api`, `/nats` (the production-like entry) |
| 3000 | web dev server (Vite) |
| 3001 | web container (built image) |
| 3333 | API dev server |
| 4321 | docs dev server |
| 5432 | PostgreSQL (`--profile postgres`) |
| 4222 / 4223 | NATS client / WebSocket (node 1) |
| 1883 | MQTT into NATS (network servers) |
| 8181 | InfluxDB 3 |
| 8888 | InfluxDB 3 Explorer |
| 8889 / 8890 / 1935 | MediaMTX WebRTC / LL-HLS, RTMP in (`media` profile) |
| 9090 / 3002 | Prometheus / Grafana (`observability` profile) |

## Tests and checks

```bash
cd apps/api && bun test                       # API
cd apps/web && npx tsc -p tsconfig.app.json   # web type check (tsc -p . checks nothing)
cd services/parser && go test ./...           # any Go module; go.work at the root ties them together
pnpm lint && pnpm typecheck                   # the whole workspace through Turborepo
```

Tests that touch the database or mail run with `EMAIL_HOST=` (empty) and `MAIL_DISABLED=true`.

## Stopping and resetting

```bash
cd infra/docker
docker compose stop                 # keep data
docker compose down                 # remove containers, keep volumes
docker compose down -v              # remove volumes too: NATS streams, InfluxDB data, generated keys
```
