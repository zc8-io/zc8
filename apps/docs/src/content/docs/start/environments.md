---
title: Environments
description: Local development versus production, and the two ways to run production.
---

The same container images run everywhere; what changes is how many replicas run and where.

| | Local development | Production: one machine | Production: Kubernetes |
| --- | --- | --- | --- |
| **For** | Changing zc8's code | A Pi, a VM, a lab server | A campus or company cluster |
| **Files** | `infra/docker/docker-compose.yaml` | `deploy/node/compose.yaml` + `.env` | `deploy/helm/zc8` + your values |
| **NATS** | 3-node cluster (like production) | 1 node | 3 nodes, JetStream replicated |
| **Go services** | each in its own container | all in one container (`services/edge`) | one Deployment each, scaled on their own |
| **API / web** | on your machine, hot reload (also as containers) | containers | Deployments behind the ingress |
| **PostgreSQL** | a local Postgres 18 | container in the same Compose | CloudNativePG, 3 instances, backups |
| **HTTPS** | no (`http://localhost`) | Caddy + Let's Encrypt | cert-manager / your ingress |
| **Monitoring** | `--profile observability` | `--profile observability` (VictoriaMetrics) | kube-prometheus-stack + alerts |
| **Guide** | [Local development](/docs/development/local/) | [Docker Compose](/docs/production/docker-compose/) | [Kubernetes](/docs/production/kubernetes/overview/) |

## Rules that keep them apart

- **Local development is always Docker Compose.** Nothing in it is meant to be reachable from the
  internet: fixed development passwords, plain HTTP, the stub identities NATS falls back to.
- **Production never uses the development Compose file.** It uses `deploy/node` (one machine) or the
  Helm chart (Kubernetes), with its own generated secrets.
- **A development machine never writes to a production database or broker.** Point the local stack
  only at local services.
- **Production images are built and tagged** (`docker buildx bake`), never built on the server from a
  working copy with uncommitted changes.
