---
title: Tested versions
description: The versions every guide was written and tested with.
---

The guides were tested with these versions (December 2026). Newer patch releases are usually fine;
read the release notes before a minor or major upgrade, and always pin chart versions.

## Platform (Kubernetes)

| Component | Version | Notes |
| --- | --- | --- |
| Rook-Ceph | v1.19.0 | CephFS driver disabled |
| kube-prometheus-stack | chart 92.21.2 | release `kps`, namespace `monitoring` |
| NATS | 2.15.2 (chart 2.15.2) | 3 servers, JetStream R3 |
| Lakekeeper | v0.15.1 | Iceberg REST catalog of the data lake (D89), its own Postgres 18 |
| iceberg-go | v0.8.0 | the lake writer (`services/output/lake`) |
| DuckDB (`@duckdb/node-api`) | 1.5.6-r.2 | the API's lake reader and SQL endpoint, extensions iceberg/httpfs/avro baked into the image |
| curl image | curlimages/curl 8.11.1 | `lake-init` (bootstrap + warehouse) |
| nsc | 2.15.0 | operator and account keys |
| PostgreSQL | 18 | CloudNativePG + Barman Cloud plugin |
| Garage | v1.0.1 | S3-compatible backup store |
| Kong ingress | chart 0.12.0 | when Kong is the ingress (Gateway API) |

## zc8 stack (Compose and images)

| Component | Version |
| --- | --- |
| Caddy (edge) | 2.10.2 |
| NATS | 2.15.2 |
| PostgreSQL | 18 |
| InfluxDB 3 Core | 3.10.3 |
| MediaMTX | 1.21.3 |
| nginx (web image) | 1.29 |
| Prometheus (local dev) | 2.55.1 |
| VictoriaMetrics (one machine) | 1.106.1 |
| Grafana (local dev) | 11.3.0 |

## Toolchain

| Tool | Version |
| --- | --- |
| Bun | 1.3 |
| Node.js | 22+ |
| pnpm | 11.12 |
| Turborepo | 2.x |
| Go | 1.26 |
| Astro / Starlight (these docs) | 7.4 / 0.43 |
