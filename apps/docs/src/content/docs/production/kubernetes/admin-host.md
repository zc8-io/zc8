---
title: "Admin host layout"
description: "Where the runbooks, keys, backups and nightly jobs live on the admin host."
---

Runbooks for the stateful services on the ${DOMAIN} Kubernetes cluster. One folder per tool;
`platform-setup.md` is the cross-tool guide (every step, in the order a fresh cluster is built).

| Folder | Tool | What's in it |
| --- | --- | --- |
| [`platform-setup.md`](/docs/production/kubernetes/platform-setup/) | all | Step-by-step build of the whole platform: Rook-Ceph, PostgreSQL, Prometheus, NATS behind Kong, backups |
| [`prometheus/`](/docs/production/kubernetes/monitoring/) | kube-prometheus-stack | Runbook, Helm values (`values-kps.yaml`), its Ceph pool + StorageClass |
| [`nats/`](/docs/production/kubernetes/nats/) | NATS + JetStream | Runbook, storage, auth bootstrap, TLS, streams, network policy, nightly backup, ingest changes; `reference/` = auth callout + the cluster's copy of the design prompt |
| [`postgres/`](/docs/production/kubernetes/postgres/) | CloudNativePG | Runbook (`README.md`, current), the earlier full setup guide (`setup-guide.md`), health check, PodMonitor, scheduled backups |
| [`backups/`](/docs/production/kubernetes/backups/) | Garage, rclone, logrotate | The backup chain (cluster → Garage on ${ADMIN_HOST} → SharePoint), nightly jobs, crontab, logs, morning check |

## Where these live on the admin host

The runbooks are run on **${ADMIN_HOST}** (`${ADMIN_HOST_IP}`), where the kubespray inventory keeps them under
`k8s/` = `${K8S_DIR}`. Paths in the
runbooks (`k8s/_storage/...`, `k8s/_monitoring`) are those host paths:

| This repo | On ${ADMIN_HOST} |
| --- | --- |
| `prometheus/` | `k8s/_monitoring/` |
| `nats/` | `k8s/_storage/nats/` |
| `postgres/` | `k8s/_storage/pg-pool/` |
| `backups/` | `k8s/_storage/` (README, `.gitignore`), `k8s/_storage/offsite/`, `k8s/_storage/logs/` |

Only on ${ADMIN_HOST} (not copied here): NATS keys and credentials (`.nsc/`, `out/`, `backups/`), job logs,
and some NATS files the runbook lists — `values-nats.yaml`, `nats-healthcheck.sh`, the Kong files
(`04-kong-*`), `renew-public-cert.sh`, `test/`. Secrets never go into Git (see `backups/README.md` §7).

Application-side NATS design (subjects, streams, auth callout as zc8 uses them) is in [NATS design](/docs/engineering/nats-design/);
platform decisions in [Decision register](/docs/engineering/decisions/).
