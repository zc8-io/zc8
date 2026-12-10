---
title: One machine (Docker Compose)
description: Install zc8 on a Raspberry Pi, a VM or a lab server with deploy/node.
---

`deploy/node` runs the whole platform on one machine: PostgreSQL, InfluxDB 3, one NATS node, the Go
pipeline in one container (`services/edge`), the API, the web app (with these docs) and Caddy as the
edge.

## Requirements

- 64-bit Linux (Raspberry Pi OS 64-bit, Debian, Ubuntu) on arm64 or amd64; 4 GB RAM minimum, 8 GB
  recommended; an SSD rather than an SD card.
- Docker Engine with the Compose plugin.
- Ports 80 and 443 reachable if it will have a public name (Let's Encrypt).

## Install

```bash
git clone <repository-url> zc8 && cd zc8/deploy/node
cp .env.example .env
```

Edit `.env`:

| Variable | What |
| --- | --- |
| `PUBLIC_URL` | the address users open, e.g. `https://zc8.example.edu.br` (or `http://<lan-ip>` on a LAN) |
| `SITE_ADDRESS` | what Caddy answers: `:80` for plain HTTP, or the host name for automatic HTTPS |
| `POSTGRES_PASSWORD` | a long random password (`openssl rand -base64 24`) |
| `SECRETS_KEY` | `openssl rand -base64 32` — back it up outside the machine |
| `EDGE_HTTP_PORT` / `EDGE_HTTPS_PORT` | host ports of the edge (80 / 443) |
| `INGEST_HTTP_PORT` | devices' HTTP ingest port |
| `ZC8_ADMIN_EMAIL` / `ZC8_ADMIN_PASSWORD` | optional: create the platform admin on first start (remove afterwards) |
| `ZC8_REGISTRY` / `ZC8_VERSION` | optional: pull released images instead of building |

```bash
docker compose up -d                  # builds the first time, or pulls ZC8_REGISTRY/ZC8_VERSION
docker compose logs -f api | grep -m1 'setup code'
```

On first start NATS keys and the browser signing key are generated, the streams are created (one
replica), and the API applies every migration and row-level security. Open `PUBLIC_URL/setup`, enter the
code, create the platform admin, then the organization in `/admin`.

## Monitoring

```bash
docker compose --profile observability up -d     # VictoriaMetrics + NATS exporter
```

The API is already pointed at it (`http://metrics:8428`, 15 days of data), so **Platform health** in
`/admin` shows every service as soon as it runs.

## Cameras (video gateway)

The video gateway is opt-in: MediaMTX, its agent and the RTMP ingest for DJI apps, the same three containers
as on Kubernetes. Browsers reach it through the edge, on the site's own HTTPS.

1. In zc8, **Administration › Agents › TV agents › Add TV agent**:
   - WebRTC URL `https://<your-zc8>/media/rtc`
   - HLS URL `https://<your-zc8>/media/hls`
   - RTMP URL `rtmp://<this machine's address>:1935` (only for drones)

   Copy the token (shown once).
2. In `.env`:

   ```bash
   ZCTV_TOKEN=ztv1_...
   MEDIA_PUBLIC_HOSTS=203.0.113.10     # the address browsers reach for WebRTC media (never 127.0.0.1)
   ```
3. Start it, and open UDP and TCP **8189** (WebRTC media) and TCP **1935** (RTMP) in the firewall:

   ```bash
   docker compose --profile media up -d
   ```

How many cameras, which formats, and when to add a gateway on another machine:
[Video gateways](/docs/production/kubernetes/media/#scaling-how-many-gateways-and-where).

## Updating

```bash
git pull                                  # or change ZC8_VERSION
docker compose pull && docker compose up -d
```

Migrations run on API start; they only add.

## Backups

Back up at least PostgreSQL every night, plus `.env`:

```bash
docker compose exec -T postgres pg_dumpall -U zc8 | gzip > /backup/zc8-$(date +%F).sql.gz
```

Keep copies off the machine. Restoring = a fresh install with the same `SECRETS_KEY`, then
`gunzip -c dump.sql.gz | docker compose exec -T postgres psql -U zc8 -d zc8`.
