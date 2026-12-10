---
title: Kubernetes overview
description: What the cluster provides, what the zc8 chart installs, and the order to install it in.
---

On Kubernetes the cluster provides the stateful platform (storage, PostgreSQL, NATS, monitoring) and the
`deploy/helm/zc8` chart installs zc8 itself on top of it.

## Install order

| Step | What | Guide |
| --- | --- | --- |
| 1 | Replicated block storage (Rook-Ceph), one pool + StorageClass per workload | [Storage](/docs/production/kubernetes/storage/) |
| 2 | cert-manager, CloudNativePG, PostgreSQL cluster with backups | [PostgreSQL](/docs/production/kubernetes/postgres/) |
| 3 | Monitoring: kube-prometheus-stack, alerts by email | [Monitoring](/docs/production/kubernetes/monitoring/) |
| 4 | NATS + JetStream, 3 nodes, TLS, auth callout keys | [NATS](/docs/production/kubernetes/nats/) |
| 5 | zc8: API, web, Go services, migrations | [zc8 chart](/docs/production/kubernetes/zc8/) |
| 6 | Video gateways (optional): MediaMTX + zctv-agent, RTMP ingest | [Video](/docs/production/kubernetes/media/) |
| 7 | Backups off the cluster | [Backups](/docs/production/kubernetes/backups/) |

Monitoring goes before NATS and zc8 because their charts create `PodMonitor`s, which need the Prometheus
Operator's CRDs.

## Cluster requirements

- Kubernetes 1.30+ with 3 control-plane and 3+ worker nodes (tested on a kubespray cluster).
- Raw disks on at least 3 workers for Ceph OSDs (one per node, failure domain = host).
- An ingress controller (ingress-nginx or Kong) and a way to reach it from outside.
- `kubectl`, `helm` 3 with the `helm-diff` plugin, on an admin host.
- Optional: KEDA (the parser scales on the JetStream backlog), MetalLB (a LoadBalancer IP for WebRTC on
  bare metal).

## Habits that prevent incidents

- **Always pin chart versions** (`--version`) and keep values files in Git. An unpinned
  `helm upgrade` jumps to the latest chart.
- **`helm diff upgrade` before every `helm upgrade`.**
- **Secrets are created with `kubectl create secret`, never committed.** Pipe them
  (`... | kubectl create secret generic x --from-file=key=/dev/stdin`) so they never appear in the
  terminal or shell history.
- **One Ceph pool per workload with a quota**, so one application can't fill the cluster.
- **A read-only check script per component**, run after every change.
