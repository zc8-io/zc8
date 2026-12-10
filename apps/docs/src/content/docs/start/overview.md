---
title: What zc8 is
description: The pieces of zc8 and how data flows through them.
---

zc8 is a multi-tenant IoT platform. An **organization** (a campus, a company) owns devices, assets and
apps; **teams** inside it get access to parts of it. Devices send data over LoRaWAN, MQTT, HTTP, NATS or
OCPP (EV chargers); zc8 decodes it once, stores it, and shows it live and as history in apps such as
Maps, Energy & Water, Smart Buildings, TVs, Drones and Kiosk. Every app is described in [Apps](/docs/apps/overview/).

## The pieces

| Piece | What it does | Built with |
| --- | --- | --- |
| **Web app** (`apps/web`) | Every screen: apps, administration, public pages, player screens | React, TanStack Router, Vite |
| **API** (`apps/api`) | Accounts, organizations, devices, settings, background jobs; reads history | Bun, Elysia, Drizzle, Better Auth |
| **NATS + JetStream** | The message backbone: device ingest, decoded data, live updates, commands | NATS 2.x, 3 nodes |
| **Go services** (`services/*`) | Ingest adapters (HTTP, MQTT, LoRaWAN, OCPP, uploads), the parser, outputs (InfluxDB, webhooks, MQTT), the command dispatcher, NATS auth | Go |
| **PostgreSQL** | Everything that isn't a time series: accounts, registry, settings, apps' data. Row-level security per organization | PostgreSQL 18 |
| **InfluxDB 3** | Time series (sensor readings) | InfluxDB 3 Core |
| **Edge** | The one public entry point: `/` web, `/api`, `/nats`, `/ocpp`, `/docs` | Caddy (or a Kubernetes ingress) |
| **Video gateway** (optional) | Cameras and drone video to the browser (WebRTC, LL-HLS), RTMP and SRT in | MediaMTX + zctv-agent |
| **Monitoring** (optional) | Metrics of every service, alerts by email | Prometheus, Alertmanager, Grafana |

## How a reading travels

```
device ──▶ adapter (HTTP / MQTT / LoRaWAN / OCPP) ──▶ JetStream INGEST
                                                        │
                                                   parser (decode once)
                                                        │
          ┌─────────────────────┬──────────────────────┼───────────────────────┐
          ▼                     ▼                      ▼                       ▼
   JetStream DATA         live (rt.*) to         last value (KV)        online/offline
          │               browsers and TVs        per device               events
          ▼
   outputs: InfluxDB, webhooks, MQTT
```

The browser never talks to a database: it calls the API on the same origin (`/api`) and receives live
data over NATS WebSocket (`/nats`) with a short-lived token the API issues.

## Configuration in one sentence

The environment holds only **`DATABASE_URL`** and **`SECRETS_KEY`**; everything else (public URL, mail,
maps keys, NATS addresses, sign-in providers, integrations) is set in the web app and stored encrypted in
PostgreSQL. See [Configuration](/docs/reference/configuration/).
