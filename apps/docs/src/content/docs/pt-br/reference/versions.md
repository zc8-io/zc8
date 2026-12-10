---
title: Versões testadas
description: As versões com que cada guia foi escrito e testado.
---

Os guias foram testados com estas versões (dezembro de 2026). Versões de correção mais novas costumam
funcionar; leia as notas de versão antes de uma atualização menor ou maior, e sempre fixe a versão dos
charts.

## Plataforma (Kubernetes)

| Componente | Versão | Observações |
| --- | --- | --- |
| Rook-Ceph | v1.19.0 | driver CephFS desligado |
| kube-prometheus-stack | chart 92.21.2 | release `kps`, namespace `monitoring` |
| NATS | 2.15.2 (chart 2.15.2) | 3 servidores, JetStream R3 |
| Lakekeeper | v0.15.1 | Catálogo REST Iceberg do data lake (D89), com o próprio Postgres 18 |
| iceberg-go | v0.8.0 | o gravador do lake (`services/output/lake`) |
| DuckDB (`@duckdb/node-api`) | 1.5.6-r.2 | o leitor do lake e o endpoint SQL da API, extensões iceberg/httpfs/avro já na imagem |
| imagem curl | curlimages/curl 8.11.1 | `lake-init` (bootstrap + warehouse) |
| nsc | 2.15.0 | chaves de operador e contas |
| PostgreSQL | 18 | CloudNativePG + plugin Barman Cloud |
| Garage | v1.0.1 | armazenamento de backup compatível com S3 |
| Kong ingress | chart 0.12.0 | quando o Kong é o ingress (Gateway API) |

## Stack do zc8 (Compose e imagens)

| Componente | Versão |
| --- | --- |
| Caddy (edge) | 2.10.2 |
| NATS | 2.15.2 |
| PostgreSQL | 18 |
| InfluxDB 3 Core | 3.10.3 |
| MediaMTX | 1.21.3 |
| nginx (imagem web) | 1.29 |
| Prometheus (desenvolvimento local) | 2.55.1 |
| VictoriaMetrics (uma máquina) | 1.106.1 |
| Grafana (desenvolvimento local) | 11.3.0 |

## Ferramentas

| Ferramenta | Versão |
| --- | --- |
| Bun | 1.3 |
| Node.js | 22+ |
| pnpm | 11.12 |
| Turborepo | 2.x |
| Go | 1.26 |
| Astro / Starlight (estas docs) | 7.4 / 0.43 |
