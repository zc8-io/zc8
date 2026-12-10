---
title: "Platform build guide"
description: "Every step to build the Kubernetes platform from scratch, in order: nodes, Ceph, operators, PostgreSQL, Prometheus, NATS, ingress, backups."
---

Step-by-step record of how the stateful platform on the ${DOMAIN} cluster was built:
Rook-Ceph storage, PostgreSQL (CloudNativePG), Prometheus, NATS + JetStream behind Kong,
and the backup chain (Garage on ${ADMIN_HOST} → SharePoint). Each step lists its commands and
the check that proves it worked, in the order used. Following it top to bottom rebuilds
the platform on a fresh cluster.

Detailed runbooks for each service (every option explained, troubleshooting, restores):

| Runbook | Path |
| --- | --- |
| PostgreSQL | `k8s/_storage/pg-pool/README.md` |
| NATS | `k8s/_storage/nats/README.md` |
| Off-site backups | `k8s/_storage/offsite/README.md` |
| Storage, schedule, crontab overview | `k8s/_storage/README.md` |
| Prometheus | `k8s/_monitoring/README.md` |

`k8s/` = `${K8S_DIR}` on
`${ADMIN_HOST}`.

---

## Contents

0. [Overview](#0-overview)
1. [Prerequisites](#1-prerequisites)
2. [Nodes: time sync and disk space](#2-nodes-time-sync-and-disk-space)
3. [Storage: Ceph pools and StorageClasses](#3-storage-ceph-pools-and-storageclasses)
4. [Operators: cert-manager, CloudNativePG, Barman Cloud](#4-operators-cert-manager-cloudnativepg-barman-cloud)
5. [Garage on ${ADMIN_HOST} (backup target)](#5-garage-on-admin_host-backup-target)
6. [PostgreSQL pg-main](#6-postgresql-pg-main)
7. [Prometheus (kube-prometheus-stack)](#7-prometheus-kube-prometheus-stack)
8. [NATS + JetStream](#8-nats--jetstream)
9. [Kong: public access to NATS](#9-kong-public-access-to-nats)
10. [NATS streams, network policy, backups, clients](#10-nats-streams-network-policy-backups-clients)
11. [Off-site copy to SharePoint](#11-off-site-copy-to-sharepoint)
12. [Nightly schedule, crontab and logs](#12-nightly-schedule-crontab-and-logs)
13. [Verification checklist](#13-verification-checklist)
14. [Incidents and lessons learned](#14-incidents-and-lessons-learned)
15. [Still to do](#15-still-to-do)
16. [Secrets inventory](#16-secrets-inventory)
17. [Another instance (cloud or fresh cluster)](#17-another-instance-cloud-or-fresh-cluster)
18. [File index](#18-file-index)

---

## 0. Overview

### What runs where

| Component | Where | Version | Purpose |
| --- | --- | --- | --- |
| Kubernetes (Kubespray) | 3 control planes + 4 workers | inventory `prod-v2.31.0` | the cluster |
| Rook-Ceph | OSDs on workers 1–3 (120 GiB raw SSD) | 1.19 | block storage |
| cert-manager | `cert-manager` | Helm | certificates (Barman plugin, NATS internal CA) |
| CloudNativePG + Barman Cloud plugin | `cnpg-system` | 1.30 | Postgres operator and S3 backups |
| PostgreSQL `pg-main` | `postgres` | PostgreSQL 18 | primary + 2 sync replicas, PgBouncer pooler |
| kube-prometheus-stack (`kps`) | `monitoring` | chart 92.21.2 | Prometheus, Alertmanager, node-exporter |
| NATS `nats` | `nats` | chart 2.15.2, NATS 2.15.2 | 3 servers, JetStream R3, operator/JWT auth |
| Kong (`kong-ingress`) | `kong-ingress` | chart `kong/ingress` 0.12.0 (Kong 3.6) | Gateway API ingress; NATS WebSocket + TLS passthrough |
| Istio | `istio-system` | revision `1-28-0` | mesh for some apps (not for `nats`) |
| Grafana `grafana-prod` | `prod-monitoring` | chart grafana-10.5.15 | public IoT dashboards (${GRAFANA_HOST}); will read Prometheus |
| Garage | `${ADMIN_HOST}` (Docker) | — | S3 backup target for Postgres and NATS |
| SharePoint `${OFFSITE_FOLDER}` | Microsoft 365 | rclone ≥ 1.68 | encrypted off-site copy |

### Nodes (subnet `${NODE_SUBNET}`)

| Node | IP | Role |
| --- | --- | --- |
| k8s-control-plane-1 | ${CP1_IP} | control plane, cluster time source |
| k8s-control-plane-2 | ${CP2_IP} | control plane |
| k8s-control-plane-3 | ${CP3_IP} | control plane |
| k8s-worker-1 | ${WORKER1_IP} | worker, Ceph OSD + mon |
| k8s-worker-2 | ${WORKER2_IP} | worker, Ceph OSD + mon |
| k8s-worker-3 | ${WORKER3_IP} | worker, Ceph OSD + mon |
| k8s-worker-4 | ${WORKER4_IP} | worker (no Ceph disks; mounts Ceph volumes over the network) |
| ${ADMIN_HOST} | ${ADMIN_HOST_IP} | admin machine (`kubectl`, `helm`, `nsc`) and Garage |

Other addresses: Kong proxy LoadBalancer `${INGRESS_LB_IP}`; NodeLocal DNS
`169.254.25.10`; CoreDNS Service `10.233.0.3`.

**Capacity is tight.** Workers have ~1.4 cores and ~7 GiB each; workers 1–3 run at
89–96% of their memory requests (Ceph + Postgres + NATS). Control planes (3 GiB) are
tainted. Every new workload must state small requests; worker-4 is where the room is.

### Data and backup flow

```
devices ──▶ Kong (${ZC8_HOST}) ──▶ NATS (JetStream R3, Ceph nats-pool) ──▶ zc8 services ──▶ Postgres / InfluxDB
                                                                   │
Postgres ─Barman: WAL continuous + base daily 20:00─▶ Garage pg-backups   (7 d)  ─┐
NATS ─CronJob 23:30────────────────────────────────▶ Garage nats-backups (14 d) ─┼─ 00:00 offsite-backup.sh ─▶ SharePoint (30 d)
NATS keys (${ADMIN_HOST}) ─age, when changed────────────▶ _storage/nats/backups ───────┘
```

### Folder layout on ${ADMIN_HOST}

```
k8s/
  README.md              this guide
  _storage/
    README.md            schedule, crontab, logs overview
    .gitignore           keys, credentials, backups, logs stay out of Git
    pg-pool/             Postgres: YAML, pg-healthcheck.sh, runbook
    nats/                NATS kit: values, manifests, scripts, runbook
      .nsc/ out/           NATS keys and credentials (secret, never in Git)
      backups/             age-encrypted copies of .nsc + out (never in Git)
    offsite/             offsite-backup.sh + runbook
    logs/                nightly logs + logrotate.conf
  _monitoring/           Prometheus: values, storage, runbook
```

---

## 1. Prerequisites

**On ${ADMIN_HOST} (admin machine):**

| Tool | Version / note |
| --- | --- |
| `kubectl` | cluster admin kubeconfig |
| `helm` + `helm-diff` plugin | `helm plugin install https://github.com/databus23/helm-diff --verify=false` |
| `krew` + `kubectl cnpg` | `kubectl krew install cnpg` |
| `jq`, `openssl`, `curl` | |
| `nsc` | ≥ 2.15: `curl -sSfL https://raw.githubusercontent.com/nats-io/nsc/main/install.sh \| sh -s -- -t v2.15.0` |
| `age` | `sudo apt install -y age` |
| `rclone` | ≥ 1.68 from rclone.org: `curl https://rclone.org/install.sh \| sudo bash` |
| Docker | for Garage; `sudo usermod -aG docker $USER` |

**Cluster health before anything:**

```bash
kubectl get nodes -o wide                                                  # all Ready
kubectl -n rook-ceph exec -it deploy/rook-ceph-tools -- ceph status        # HEALTH_OK
kubectl -n rook-ceph exec -it deploy/rook-ceph-tools -- ceph df
kubectl describe nodes | grep -A8 'Allocated resources'                    # room left per node
```

> **zsh:** quote any argument containing `[*]` (e.g. `-o 'custom-columns=...'`).

---

## 2. Nodes: time sync and disk space

Ceph monitors need clocks within 50 ms; `systemd-timesyncd` drifted up to 240 ms.

**chrony on k8s-control-plane-1 (time source for the subnet):**

```bash
sudo apt install -y chrony
echo "pool br.pool.ntp.org iburst maxsources 4" | sudo tee /etc/chrony/sources.d/br-pool.sources
sudo tee /etc/chrony/conf.d/local-server.conf <<'EOF'
local stratum 10
allow ${NODE_SUBNET}
EOF
sudo systemctl restart chrony
```

**chrony on every other node and ${ADMIN_HOST}:**

```bash
sudo apt install -y chrony
echo "pool br.pool.ntp.org iburst maxsources 4" | sudo tee /etc/chrony/sources.d/br-pool.sources
echo "server ${CP1_IP} iburst prefer" | sudo tee /etc/chrony/sources.d/cluster.sources
sudo systemctl restart chrony
```

**Disk space** (Ceph mons warn under 30% free on the root disk):

```bash
sudo crictl rmi --prune
sudo journalctl --vacuum-size=200M
sudo sed -i 's/^#\?SystemMaxUse=.*/SystemMaxUse=200M/' /etc/systemd/journald.conf
sudo systemctl restart systemd-journald
sudo vgs && sudo lvextend -r -l +100%FREE /dev/ubuntu-vg/ubuntu-lv     # if VFree > 0
```

**Check:** `chronyc tracking` (`Leap status: Normal`) on each node;
`ceph time-sync-status` and `ceph status` → `HEALTH_OK`.

**Rook:** the CephFS CSI driver was disabled (no CephFilesystem exists; it reserved
resources): `ROOK_CSI_ENABLE_CEPHFS: "false"` in `rook-ceph-operator-config`. On the next
`helm upgrade` of Rook add `--set csi.enableCephfsDriver=false`.

---

## 3. Storage: Ceph pools and StorageClasses

One pool per stateful service, each with its own StorageClass. Services that replicate
their own data (Postgres ×3, NATS R3) or whose data can be rebuilt (metrics) use 2 Ceph
copies.

| Pool | Copies | Quota | StorageClass | Used by | File |
| --- | --- | --- | --- | --- | --- |
| `replicapool` | 3 | — | `rook-ceph-block` | pre-existing workloads | (Rook default) |
| `pg-pool` | 2 | — | `rook-ceph-block-pg` | Postgres data + WAL | `_storage/pg-pool/pg-storage.yaml` |
| `nats-pool` | 2 | 16Gi | `rook-ceph-block-nats` | NATS JetStream | `_storage/nats/00-nats-storage.yaml` |
| `monitoring-pool` | 2 | 12Gi | `rook-ceph-block-monitoring` | Prometheus | `_monitoring/00-monitoring-storage.yaml` |

All StorageClasses share the same settings: RBD CSI, `ext4` (xfs can deadlock next to
OSDs), `reclaimPolicy: Retain` (data survives an accidental PVC delete),
`allowVolumeExpansion: true`, `volumeBindingMode: WaitForFirstConsumer` (a PVC stays
`Pending` until its pod is scheduled — normal).

```bash
kubectl apply -f _storage/pg-pool/pg-storage.yaml
kubectl apply -f "$DOCS/files/kubernetes/nats/00-nats-storage.yaml"
kubectl apply -f "$DOCS/files/kubernetes/monitoring/00-monitoring-storage.yaml"
kubectl -n rook-ceph get cephblockpool                 # all PHASE Ready
kubectl get storageclass
```

---

## 4. Operators: cert-manager, CloudNativePG, Barman Cloud

```bash
helm repo add jetstack https://charts.jetstack.io
helm upgrade --install cert-manager jetstack/cert-manager \
  --namespace cert-manager --create-namespace --version <pinned> --set crds.enabled=true

helm repo add cnpg https://cloudnative-pg.github.io/charts
helm upgrade --install cnpg cnpg/cloudnative-pg --namespace cnpg-system --create-namespace --version <pinned>
kubectl krew install cnpg

kubectl apply -f https://github.com/cloudnative-pg/plugin-barman-cloud/releases/download/<VERSION>/manifest.yaml
kubectl -n cnpg-system get pods                         # operator and barman-cloud Running
```

Always pass `--version` (the one `helm list -A` shows) on upgrades: an unpinned upgrade
pulls the latest chart.

---

## 5. Garage on ${ADMIN_HOST} (backup target)

All on ${ADMIN_HOST}. Garage must stay up: if Postgres can't archive WAL, its 2Gi WAL volumes
fill and Postgres stops accepting writes.

```bash
sudo mkdir -p /srv/garage/meta /srv/garage/data
sudo tee /etc/garage.toml >/dev/null <<EOF
metadata_dir = "/var/lib/garage/meta"
data_dir = "/var/lib/garage/data"
db_engine = "lmdb"
replication_factor = 1
rpc_bind_addr = "127.0.0.1:3901"
rpc_secret = "$(openssl rand -hex 32)"

[s3_api]
s3_region = "us-east-1"
api_bind_addr = "[::]:3900"
EOF
sudo chmod 600 /etc/garage.toml

docker run -d --name garage --restart unless-stopped --network host \
  -v /etc/garage.toml:/etc/garage.toml:ro \
  -v /srv/garage/meta:/var/lib/garage/meta -v /srv/garage/data:/var/lib/garage/data \
  dxflrs/garage:<version>

alias garage="docker exec -ti garage /garage"
garage status                                           # node ID
garage layout assign -z home -c 5G <node-id>
garage layout apply --version 1
```

**Buckets and keys** (what Garage holds today):

```bash
garage bucket create pg-backups;   garage bucket set-quotas pg-backups   --max-size 2GiB
garage bucket create nats-backups; garage bucket set-quotas nats-backups --max-size 512MiB

garage key create pg-backup-key                         # note Key ID + Secret key each time
garage bucket allow --read --write --owner pg-backups   --key pg-backup-key
garage key create nats-backup-key
garage bucket allow --read --write --owner nats-backups --key nats-backup-key
garage key create offsite-reader                        # read-only, for the off-site script
garage bucket allow --read pg-backups   --key offsite-reader
garage bucket allow --read nats-backups --key offsite-reader
```

| Bucket | Quota | Writer key | Reader key |
| --- | --- | --- | --- |
| `pg-backups` | 2GiB | `pg-backup-key` (CNPG Barman) | `offsite-reader` |
| `nats-backups` | 512MiB | `nats-backup-key` (NATS CronJob) | `offsite-reader` |

**Firewall:** only the workers reach the S3 port (Garage runs with host networking, so
`ufw` applies):

```bash
for ip in ${WORKER1_IP} ${WORKER2_IP} ${WORKER3_IP} ${WORKER4_IP}; do
  sudo ufw allow from $ip to any port 3900 proto tcp
done
```

**Check:** `garage bucket info pg-backups` and `garage bucket info nats-backups` list
their keys. Endpoint for every client: `http://${ADMIN_HOST_IP}:3900`, region `us-east-1`,
path-style.

---

## 6. PostgreSQL pg-main

Details and full YAML: `_storage/pg-pool/README.md`. In order:

**6.1 Connect to Garage** — Secret `pg-backup-creds` (keys `ACCESS_KEY_ID`,
`ACCESS_SECRET_KEY`) and ObjectStore `pg-backup-store`:

```bash
kubectl create namespace postgres
kubectl -n postgres create secret generic pg-backup-creds \
  --from-literal=ACCESS_KEY_ID=<pg-backup-key id> --from-literal=ACCESS_SECRET_KEY=<secret>
kubectl apply -f _storage/pg-pool/pg-objectstore.yaml
#   destinationPath s3://pg-backups/pg-main, endpointURL http://${ADMIN_HOST_IP}:3900,
#   gzip for data and WAL, retentionPolicy 7d
```

**6.2 Cluster** — `pg-cluster.yaml`: 3 instances (one per worker), PostgreSQL 18, 5Gi data +
2Gi WAL on `rook-ceph-block-pg`, synchronous replication, Barman plugin for WAL archiving,
managed roles.

```bash
kubectl apply -f _storage/pg-pool/pg-cluster.yaml
kubectl cnpg status pg-main -n postgres                  # 3 ready, sync standby, archiving OK
```

**6.3 Daily base backup** — `pg-scheduled-backup.yaml`, ScheduledBackup `pg-main-daily`,
`schedule: "0 0 23 * * *"` (6 fields, UTC → 20:00 São Paulo), `method: plugin`,
`backupOwnerReference: self`, `immediate: true`. WAL is archived continuously, so recovery
works to any moment of the last 7 days; daily base backups keep restores short.

```bash
kubectl apply -f "$DOCS/files/kubernetes/postgres/pg-scheduled-backup.yaml"
kubectl -n postgres delete scheduledbackups.postgresql.cnpg.io pg-main-weekly --ignore-not-found
kubectl -n postgres get scheduledbackups.postgresql.cnpg.io     # only pg-main-daily
kubectl -n postgres get backups.postgresql.cnpg.io              # newest: completed
```

The cluster first ran `pg-main-weekly` (Sundays 03:00). Deleting it also removed its
`Backup` objects from `kubectl get backups` (`backupOwnerReference: self`); the backup
data in Garage is untouched and restorable.

**6.4 Pooler** — `pg-pooler.yaml`: PgBouncer `pg-main-pooler-rw`, 2 instances, transaction
mode, `default_pool_size: 20`. Applications connect to `pg-main-pooler-rw.postgres.svc:5432`.

**6.5 Databases and users** — declared in YAML: password Secret (type basic-auth,
`username` = role name, label `cnpg.io/reload=true`), role in `managed.roles` of
`pg-cluster.yaml`, `Database` resource.

| Database | Owner | Credentials Secret |
| --- | --- | --- |
| `platform` | `platform` | `pg-main-app` (created by CNPG) |
| `iot` | `iot` | `pg-iot-user` |

**6.6 Restore test** (every 3 months) — `pg-restore-test.yaml` bootstraps a 1-instance
cluster from the object store; check a marker table; delete it.

**Check:** `kubectl cnpg status pg-main -n postgres` shows 3 instances, streaming
replication, WAL archiving working and a recovery window.

---

## 7. Prometheus (kube-prometheus-stack)

Installed **before NATS**, because the NATS chart's PodMonitor needs the Prometheus
Operator CRDs. Namespace `monitoring` (operations data), separate from `prod-monitoring`
(the public IoT Grafana).

```bash
helm repo add prometheus-community https://prometheus-community.github.io/helm-charts
helm repo update
helm upgrade --install kps prometheus-community/kube-prometheus-stack -n monitoring \
  --create-namespace --version 92.21.2 -f _monitoring/values-kps.yaml --wait --timeout 10m
```

What `values-kps.yaml` sets:

| Setting | Value | Why |
| --- | --- | --- |
| `fullnameOverride` | `kps` | Service `kps-prometheus.monitoring.svc:9090` |
| `crds.upgradeJob.enabled` | `true`, busybox `1.37.0` | CRDs updated automatically on chart upgrades |
| `grafana.enabled` | `false` | `grafana-prod` already exists |
| `kubeEtcd`, `kubeScheduler`, `kubeControllerManager`, `kubeProxy` | off, with their rules | Kubespray binds them to 127.0.0.1: unreachable, would alert forever |
| `*SelectorNilUsesHelmValues` | `false` | monitors from every namespace are picked up |
| retention | `7d` / `7GB` on a 10Gi PVC (`rook-ceph-block-monitoring`, `discard`) | was 15d / 8GB until Dec 2026 (monitoring runbook §2.3) |
| `scrapeInterval` | `30s` | |
| Prometheus resources | 100m CPU, 1Gi / 2Gi memory | worker-4 had only ~170m CPU free (200m stayed Pending) |
| affinity | prefer `k8s-worker-4` (not required) | the only node with room |

**Check:**

```bash
kubectl -n monitoring get pods -o wide        # prometheus + alertmanager on worker-4; node-exporter on all 7 nodes
kubectl -n monitoring get pvc                 # 10Gi Bound
kubectl -n monitoring exec sts/prometheus-kps-prometheus -c prometheus -- \
  promtool query instant http://localhost:9090 'sum by (job) (up) / count by (job) (up)'
#   apiserver, coredns, kubelet, kube-state-metrics, node-exporter, kps-* → all 1
```

The Prometheus image has no `wget`/`curl`; use `promtool` as above.

---

## 8. NATS + JetStream

Details: `_storage/nats/README.md`. All commands run in `k8s/_storage/nats`.

### 8.1 Namespace (outside Istio)

```bash
kubectl create namespace nats
kubectl label namespace nats istio-injection=disabled istio.io/dataplane-mode=none --overwrite
```

NATS has its own mTLS, per-subject auth and metrics; a mesh would add latency to every
replicated write and break Kong's TLS passthrough.

### 8.2 Auth bootstrap (operator / JWT)

```bash
./01-bootstrap-auth.sh            # checks nsc >= 2.15, jq, comm; asks before writing
```

It creates, in `.nsc/` (keys) and `out/` (credentials):
- operator `zc8` with system account, signing keys required; account server
  `tls://${ZC8_HOST}:4222`;
- accounts `SYS`, `AUTH` (auth callout + sentinel), `APP` (all data; tenants isolated by
  `{org}` in subjects); APP limits 12GiB disk, 1GiB memory, 2GiB per stream, 50 streams,
  1000 consumers, 20000 connections;
- scoped signing keys `device`, `member`, `orgadmin`, `public` whose permissions come from
  user tags (`org:`, `team:`, `device:`, `dash:`);
- service users `parser`, `dispatcher`, `outputs`, `api`, `adapters`, `admin`; AUTH users
  `auth-service` and `sentinel`; the callout's curve (xkey) key;
- `out/values-auth.yaml` (operator JWT, system account, resolver preload — public, may be
  committed). Everything else in `out/` and all of `.nsc/` is secret.

Load the Secrets the chart and nats-box use (README §5 of the kit), at least
`nats-admin-creds` and `nats-sys-creds`, then make the first key backup (§10.5).

### 8.3 TLS

Port 4222 presents **two certificates, chosen by SNI** (TLS-first handshake):

| Name the client uses | Certificate | Source |
| --- | --- | --- |
| `${ZC8_HOST}` (devices, outside) | public `*.${DOMAIN}` (Thawte/DigiCert) | Secret `nats-public-tls`, renewed by hand yearly |
| `nats.nats.svc` (in-cluster) | internal, CA `zc8-nats-ca` | cert-manager, `02-tls.yaml` |

Routes between servers use mutual TLS on the internal CA.

```bash
curl -fsSL "$DOCS/files/kubernetes/nats/02-tls.yaml" | envsubst "$SITE_VARS" | kubectl apply -f -
#   ClusterIssuer selfsigned-bootstrap → Certificate nats-ca (10y CA) → Issuer nats-ca-issuer
#   → Certificate nats-server-tls (90d, renew 30d before) with SANs nats, nats.nats,
#     nats.nats.svc, nats.nats.svc.cluster.local, *.nats-headless[.nats[.svc[.cluster.local]]]
kubectl -n nats get certificate                          # Ready

# public certificate, copied from Kong's https certificate (same *.${DOMAIN})
./renew-public-cert.sh                                   # writes nats/nats-public-tls; checks host + key match
shred -u privkey.pem                                     # if a key file was extracted
```

Current public certificate expires **Dec 27 2026**; renew it with the sites' `*.${DOMAIN}`
(`renew-public-cert.sh`, then the reloader picks it up without a restart).

### 8.4 Helm install

```bash
helm repo add nats https://nats-io.github.io/k8s/helm/charts/
helm upgrade --install nats nats/nats -n nats --version 2.15.2 \
  -f values-nats.yaml -f out/values-auth.yaml
kubectl -n nats get pods -o wide                         # nats-0/1/2 3/3 on different nodes
```

What `values-nats.yaml` sets:

| Area | Setting |
| --- | --- |
| Image / resources | `nats:2.15.2-alpine`; requests 100m / 512Mi, limit 1Gi; `GOMEMLIMIT=900MiB` (lowered so nats-2 could schedule) |
| Client port 4222 | TLS on, `handshake_first`, `certs` list with both certificates (chart's `cert_file`/`key_file` removed by `tls.patch` — NATS rejects both forms together) |
| Reloader | extra args to watch the public cert files (the chart only watches `cert_file`/`key_file`) |
| Cluster | 3 replicas, routes with mTLS (`verify: true`) |
| JetStream | file store 4Gi on a 5Gi PVC (`rook-ceph-block-nats`), memory store 256Mi |
| Resolver | full, `/data/resolver`, `interval: 2m`, `timeout: 1.9s` |
| WebSocket 4223 | no TLS (Kong terminates), no compression, no origin check |
| Limits | `max_payload` 1MB, `max_connections` 20000, `write_deadline` 10s, ping 30s × 2 |
| Upgrades | lame duck 10s grace / 30s; topology spread one per node (DoNotSchedule); PDB |
| Service | Kong timeouts: connect 5s, read/write 180s |
| Metrics | `promExporter` on 7777, `podMonitor.enabled: true` |
| nats-box | 0.20.1, contexts `default` (admin) and `sys`, TLS-first with the internal CA, URL `nats.nats.svc` |

**Check:**

```bash
kubectl -n nats exec deploy/nats-box -- nats --context sys server list        # 3 servers, JetStream yes
kubectl -n nats exec deploy/nats-box -- nats --context sys server check connection
kubectl -n nats port-forward svc/nats 14222:4222 &
openssl s_client -connect 127.0.0.1:14222 -servername ${ZC8_HOST}   </dev/null 2>/dev/null | openssl x509 -noout -subject -issuer -enddate
openssl s_client -connect 127.0.0.1:14222 -servername nats.nats.svc </dev/null 2>/dev/null | openssl x509 -noout -issuer -ext subjectAltName
kill %1
#   ${ZC8_HOST} → CN *.${DOMAIN} (Thawte);  nats.nats.svc → issuer zc8-nats-ca with the Service SANs
```

A brand-new cluster elects its JetStream meta leader only after all 3 servers have
started once ("no meta leader" with 2 of 3 is expected).

**In-cluster name:** clients always use `tls://nats.nats.svc:4222`. Never make `*.${DOMAIN}`
names resolve inside the cluster with CoreDNS/NodeLocal DNS rewrites (§14).

---

## 9. Kong: public access to NATS

One public name per instance, `${ZC8_HOST}` (infra can only create single-level
`*.${DOMAIN}` names):

| URL | Path through Kong |
| --- | --- |
| `https://${ZC8_HOST}/` | website (not deployed yet → 404) |
| `wss://${ZC8_HOST}/nats` | HTTPRoute on the existing `https` listener → NATS WebSocket 4223 (default for browsers and devices) |
| `tls://${ZC8_HOST}:4222` | TLS passthrough by SNI → NATS 4222 (optional raw TCP) |

**9.1 Enable Kong's stream listener** (the Helm chart shipped `KONG_STREAM_LISTEN=off`):

```bash
helm get values kong-ingress -n kong-ingress -o yaml > kong-ingress-values-before.yaml
helm diff upgrade kong-ingress kong/ingress -n kong-ingress --version 0.12.0 \
  --reuse-values -f 04-kong-helm-values.yaml
helm upgrade kong-ingress kong/ingress -n kong-ingress --version 0.12.0 \
  --reuse-values -f 04-kong-helm-values.yaml
kubectl -n kong-ingress get svc kong-ingress-gateway-proxy      # port 4222 present
```

`04-kong-helm-values.yaml`: controller env `feature_gates: "GatewayAlpha=true"`
(TLSRoute); proxy `stream` entry for 4222 with `parameters: [ssl]`.

**9.2 Gateway listener** — idempotent script; adds `nats-tcp` (4222, TLS Passthrough,
hostname `${ZC8_HOST}`, TLSRoutes from namespace `nats`) and removes the old `nats-wss`;
never touches `http`/`https`; asks before applying:

```bash
PUBLIC_HOST=${ZC8_HOST} ./04-kong-gateway-update.sh
kubectl -n kong-ingress get gateway kic-gateway-api \
  -o jsonpath='{range .spec.listeners[*]}{.name}{"\t"}{.port}{"\t"}{.hostname}{"\n"}{end}'
#   http 80 / https 443 / nats-tcp 4222 ${ZC8_HOST}
```

**9.3 Routes** — TLSRoute `nats/nats` (v1alpha2: the cluster's Gateway API CRDs are v1.1.0
experimental), HTTPRoute `kong-ingress/nats-ws` (`/nats` on `${ZC8_HOST}`, `iot.${DOMAIN}`,
`apps.${DOMAIN}`), ReferenceGrant in `nats`:

```bash
kubectl apply -f 04-kong-routes.yaml
kubectl -n nats get tlsroute nats -o jsonpath='{range .status.parents[*].conditions[*]}{.type}={.status}{"\n"}{end}'
kubectl -n kong-ingress get httproute nats-ws -o jsonpath='{range .status.parents[*].conditions[*]}{.type}={.status}{"\n"}{end}'
#   Accepted=True, Programmed=True (Kong doesn't report ResolvedRefs for TLSRoutes)
```

**9.4 End-to-end through Kong** (public DNS for `${ZC8_HOST}` not created yet, so force
Kong's IP):

```bash
curl -s -o /dev/null -w '%{http_code}\n' --http1.1 --resolve ${ZC8_HOST}:443:${INGRESS_LB_IP} \
  -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' \
  -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' https://${ZC8_HOST}/nats          # 101
openssl s_client -connect ${INGRESS_LB_IP}:4222 -servername ${ZC8_HOST} </dev/null 2>/dev/null \
  | openssl x509 -noout -subject -enddate                                            # *.${DOMAIN}
```

**9.5 nsc account server URL:**

```bash
n() { nsc --config-dir .nsc/config --data-dir .nsc/stores --keystore-dir .nsc/keys "$@"; }
n edit operator --account-jwt-server-url tls://${ZC8_HOST}:4222
```

`nsc push` needs `${ZC8_HOST}` to resolve on ${ADMIN_HOST} (public DNS, or temporarily
`${INGRESS_LB_IP} ${ZC8_HOST}` in `/etc/hosts`).

---

## 10. NATS streams, network policy, backups, clients

### 10.1 Streams and KV

Created by operations, never by application code:

```bash
kubectl -n nats exec -i deploy/nats-box -- sh -s < 03-streams.sh     # idempotent
kubectl -n nats exec deploy/nats-box -- nats stream ls --all
kubectl -n nats exec deploy/nats-box -- nats kv ls
```

| Stream | Subjects | Storage | Limits |
| --- | --- | --- | --- |
| `INGEST`* | `ingest.>` | file R3 | 48h / 1GiB, dedup 2m — every input as received |
| `DATA` | `telemetry.data.>` | file R3 | 72h / 2GiB, dedup 30s, direct get |
| `COMMANDS` | `commands.>` | file R3 | 1h / 64MiB, per-message TTL, dedup 2m |
| `SVC` | `svc.>` | memory R1 | 5m, 1 per subject |
| KV `LAST` / `GAPS` | — | memory R3 / file R3 | 128MiB / 64MiB |

\* **Production currently has `RAW` (`telemetry.raw.>`) instead of `INGEST`.** The switch
(stream swap + new service permissions, verified 45/45 on a local copy) is in
`_storage/nats/CHANGES-2026-11-ingest.md`, to apply when the zc8 services are ready.

### 10.2 Network policy

```bash
kubectl apply -f "$DOCS/files/kubernetes/nats/05-networkpolicy.yaml"
```

Default deny ingress, then: 4222 open (TLS + auth protect it), 4223 only from
`kong-ingress`, 6222 only between NATS pods, 8222/7777 from `nats` and `monitoring`.

**Check right after:** `server list` (3 servers), the WebSocket `curl` of §9.4 (101), and
`promtool query instant http://localhost:9090 'up{namespace="nats"}'` (3 × 1).
Rollback: `kubectl delete -f 05-networkpolicy.yaml`.

### 10.3 Metrics

`promExporter.podMonitor.enabled: true` in `values-nats.yaml` (Helm revision 4):

```bash
helm diff upgrade nats nats/nats -n nats --version 2.15.2 -f values-nats.yaml -f out/values-auth.yaml   # only a PodMonitor
helm upgrade nats nats/nats -n nats --version 2.15.2 -f values-nats.yaml -f out/values-auth.yaml
```

### 10.4 Nightly NATS backup to Garage

```bash
kubectl -n nats create secret generic nats-backup-garage \
  --from-literal=ACCESS_KEY_ID=<nats-backup-key id> --from-literal=SECRET_ACCESS_KEY=<secret>
curl -fsSL "$DOCS/files/kubernetes/nats/06-backup.yaml" | envsubst "$SITE_VARS" | kubectl apply -f -
kubectl -n nats create job --from=cronjob/nats-backup nats-backup-check
kubectl -n nats wait --for=condition=complete job/nats-backup-check --timeout=180s
kubectl -n nats logs job/nats-backup-check -c upload                      # "Copied (new)" lines
kubectl -n nats delete job nats-backup-check
```

CronJob `nats-backup`: `schedule: "30 23 * * *"`, `timeZone: America/Sao_Paulo`.
Snapshot of KV GAPS, every stream's config, account info →
`nats-backups/cluster/<timestamp>/` (rclone to `http://${ADMIN_HOST_IP}:3900`), 14 days kept.
It needs the streams first (otherwise `stream not found (10059)`).

### 10.5 NATS key backups

`.nsc` + `out` are packed and encrypted with **age** to the public key
`age13566dplgp8pmnjt252klw7g47r5xtd6uf07xt7nak3wjlxlx8gksem8an3`; the private key lives
only in the password manager.

```bash
cd k8s/_storage/nats            # must run here: elsewhere tar packs nothing (~245-byte file)
tar czf - .nsc out | age -r age13566dplgp8pmnjt252klw7g47r5xtd6uf07xt7nak3wjlxlx8gksem8an3 \
  > backups/zc8-nsc-$(date +%F).tar.gz.age
ls -l backups/                  # several KB
```

`offsite-backup.sh` (§11) does this automatically each night when the keys changed.

### 10.6 Client namespaces

Each namespace whose pods connect to NATS gets the internal CA and its own NATS user:

```bash
kubectl -n nats get secret nats-ca -o jsonpath='{.data.ca\.crt}' | base64 -d > nats-ca.crt
for ns in zc8 campus-apps; do
  kubectl -n "$ns" create configmap nats-ca --from-file=ca.crt=nats-ca.crt --dry-run=client -o yaml | kubectl apply -f -
done
```

Test from a namespace without a NATS user — **"Authorization Violation" = pass** (DNS, TLS
and CA work; only the login is refused):

```bash
kubectl -n campus-apps run nats-test --rm -i --restart=Never --image=natsio/nats-box:0.20.1 \
  --overrides='{"spec":{"volumes":[{"name":"ca","configMap":{"name":"nats-ca"}}],"containers":[{"name":"nats-test","image":"natsio/nats-box:0.20.1","command":["sh","-c","nats --server tls://nats.nats.svc:4222 --tlsca /ca/ca.crt --tlsfirst rtt 2>&1; true"],"volumeMounts":[{"name":"ca","mountPath":"/ca"}]}]}}'
```

Applications connect to `tls://nats.nats.svc:4222` (TLS-first, CA `/etc/nats-ca/ca.crt`,
creds from a Secret). Istio: this cluster's Istio is installed by revision, so only
`istio.io/rev=1-28-0` injects sidecars; `istio-injection=enabled` (as on
`campus-apps`) does nothing.

### 10.7 NATS health check

```bash
cd k8s/_storage/nats && PUBLIC_HOST=${ZC8_HOST} ./nats-healthcheck.sh; echo "exit=$?"
```

Checks meta cluster, JetStream, KV, pods, volumes, Ceph quota, both certificates, raw TCP
and WebSocket through Kong, Kong routes, last backup (≤ 36h), auth callout (skipped until
deployed). First run (Nov 9, 2026): all OK, exit 0. `${ZC8_HOST}` must resolve to Kong on
${ADMIN_HOST}.

---

## 11. Off-site copy to SharePoint

Garage and ${ADMIN_HOST} are one machine; the off-site copy protects against losing it.
Details and restores: `_storage/offsite/README.md`.

**11.1 rclone remote `sp` (SharePoint)** — ${ADMIN_HOST} has no browser, so sign in through an
SSH tunnel:

```bash
rclone authorize "onedrive"                                   # ${ADMIN_HOST}: prints a link, waits
ssh -L 53682:127.0.0.1:53682 ${ADMIN_USER}@${ADMIN_HOST_IP}       # laptop: tunnel; open the link there
rclone config     # n → sp → onedrive → empty client id/secret → global → advanced n →
                  # web browser n → paste token → "Sharepoint site URL" → Team site → Documents
rclone mkdir sp:${OFFSITE_FOLDER}
rclone lsd sp:
```

**11.2 Encryption remote `spc`** over `sp:${OFFSITE_FOLDER}`: `crypt`,
`filename_encryption = off`, `directory_name_encryption = false` (names readable in Teams
with `.bin` added; contents encrypted), two generated passwords **saved in the password
manager**.

```bash
rclone config show spc          # type crypt, remote sp:${OFFSITE_FOLDER}, filename_encryption off
```

**11.3 Read-only Garage key** for the script, in `~/.config/offsite-backup.env` (600):

```
GARAGE_ACCESS_KEY_ID=<offsite-reader id>
GARAGE_SECRET_ACCESS_KEY=<secret>
```

**11.4 The script** — `_storage/offsite/offsite-backup.sh`:
1. NATS key backup into `_storage/nats/backups/` if `.nsc`/`out` changed (hash check);
2. `rclone copy garage:pg-backups spc:pg-backups` and `garage:nats-backups spc:nats-backups`
   — copies only, never mirrors deletions; fails if a bucket is empty or unreadable;
3. copies the newest key backup to `spc:nsc` (refuses files under 1 KB);
4. prunes off-site files older than 30 days; exit 0/1/2; lock against overlapping runs.

```bash
cd k8s/_storage/offsite
DRY_RUN=1 ./offsite-backup.sh; echo "exit=$?"
./offsite-backup.sh; echo "exit=$?"
rclone lsd spc:                                      # pg-backups, nats-backups, nsc
```

Never rename or edit files in that SharePoint folder from Teams; restore only through
`rclone … spc:`.

---

## 12. Nightly schedule, crontab and logs

| Time (São Paulo) | Job | Set in |
| --- | --- | --- |
| continuous | Postgres WAL → Garage | CNPG |
| 20:00 | Postgres base backup → Garage | `pg-scheduled-backup.yaml` (23:00 UTC) |
| 23:30 | NATS backup → Garage | `06-backup.yaml` |
| 00:00 | off-site copy → SharePoint (+ key backup if changed) | crontab |
| 00:30 / 00:35 | NATS / Postgres health checks | crontab |
| 01:00, 1st of month | log rotation | crontab |

**Crontab** (`crontab -e` as ${ADMIN_USER}):

```
# --- k8s backups and checks (${ADMIN_HOST}) ---
PATH=/usr/local/bin:/usr/bin:/bin
K=${K8S_DIR}
L=${K8S_DIR}/_storage/logs

0 0 * * * $K/_storage/offsite/offsite-backup.sh >> $L/offsite-backup.log 2>&1
30 0 * * * cd $K/_storage/nats && PUBLIC_HOST=${ZC8_HOST} ./nats-healthcheck.sh >> $L/nats-healthcheck.log 2>&1
35 0 * * * cd $K/_storage/pg-pool && ./pg-healthcheck.sh >> $L/pg-healthcheck.log 2>&1
0 1 1 * * /usr/sbin/logrotate -s $L/.logrotate.state $L/logrotate.conf
```

`PATH` is needed because cron's default has no `/usr/local/bin` (`kubectl`). Cron doesn't
expand a variable inside another, so `L` is written out in full.

**`_storage/logs/logrotate.conf`:** monthly, 12 generations, compressed, `copytruncate`.

**`_storage/.gitignore`:**

```
nats/.nsc/
nats/out/*
!nats/out/values-auth.yaml
nats/backups/
logs/*
!logs/logrotate.conf
```

**Morning check:**

```bash
grep -h -E 'WARN|FAIL|done:' $L/offsite-backup.log | tail -5
grep -h -E 'WARN|FAIL' $L/nats-healthcheck.log $L/pg-healthcheck.log | tail
kubectl -n postgres get backups.postgresql.cnpg.io | tail -3
kubectl -n nats get jobs | tail -3
```

---

## 13. Verification checklist

What was verified on this cluster (Nov 2026):

| Check | Result |
| --- | --- |
| Ceph `HEALTH_OK`, clocks in sync | ✔ |
| `pg-main` 3 instances, sync replica, WAL archiving, recovery window | ✔ |
| Prometheus jobs all up (apiserver, coredns, kubelet, kube-state-metrics, node-exporter, kps-*) | ✔ |
| NATS 3 servers, JetStream on all, routes up | ✔ |
| SNI: `${ZC8_HOST}` → `*.${DOMAIN}`; `nats.nats.svc` → `zc8-nats-ca` | ✔ |
| Client namespace test (`zc8`, `campus-apps`): "Authorization Violation" | ✔ |
| Kong listeners http/https/nats-tcp, routes Accepted/Programmed | ✔ |
| `wss://${ZC8_HOST}/nats` → 101; `tls://…:4222` → `*.${DOMAIN}` | ✔ |
| Streams + KV created; network policy applied without breaking paths | ✔ |
| NATS backup job uploaded to `nats-backups/cluster/` | ✔ |
| NATS metrics (`up{namespace="nats"}` = 3 × 1) | ✔ |
| `nats-healthcheck.sh` all OK, exit 0 | ✔ |
| Off-site copy: `spc:` holds `pg-backups`, `nats-backups`, `nsc` | ✔ |
| NATS key backup ≥ 1 KB (17 KB) | ✔ |
| Permission suite on a local copy, INGEST design | 45/45 ✔ |

---

## 14. Incidents and lessons learned

| Symptom | Cause | Fix |
| --- | --- | --- |
| Postgres / nats-2 `Pending`, "Insufficient memory" | workers 1–3 fully requested | lower requests (NATS 100m/512Mi); CephFS CSI disabled |
| "no meta leader" with 2 of 3 NATS servers | new cluster needs all 3 started once | schedule the third server |
| **Every pod's DNS failed** (`lookup … on 169.254.25.10:53: server misbehaving`) — Nov 5, 2026 | CoreDNS crash-looping: a `bind 169.254.25.10` line had entered its Corefile (`bind: cannot assign requested address`) while the old `${NATS_HOST}` rewrite was being removed | save the ConfigMap, remove the block with that `bind`, `kubectl -n kube-system rollout restart deploy/coredns`. After every Kubespray run: `kubectl -n kube-system get cm coredns -o jsonpath='{.data.Corefile}' \| grep -nE 'bind\|rewrite'` must print nothing |
| `${NATS_HOST}` DNS rewrite for in-cluster clients | design mistake | in-cluster clients use the Service name `nats.nats.svc` (own certificate by SNI); rewrite removed |
| Kong `nats-tcp` "no Kong listen with the requested protocol" | chart default `KONG_STREAM_LISTEN=off` | `04-kong-helm-values.yaml` stream listener (Kong revision 2) |
| TLSRoute `v1` rejected | Gateway API CRDs v1.1.0 only have `v1alpha2` | use `v1alpha2` |
| Re-running the listener JSON patch: "Duplicate value" | not idempotent | replaced by `04-kong-gateway-update.sh` |
| `helm plugin install` verification error | plugin unsigned | `--verify=false` |
| Public cert in NATS expired (Dec 2025) | not renewed | `renew-public-cert.sh` from Kong's certificate (now Dec 27 2026) |
| NATS rejects config with `cert_file` and `certs` | chart sets `cert_file` | `tls.patch` removes it; reloader args watch the public files |
| openssl through Kong refused before step 9.2 | listener still on old hostname | test NATS directly with `port-forward` first |
| openssl test pod ends "Error" silently | nats-box has no `openssl` | test with `nats … --tlsfirst rtt` |
| Backup job: `stream not found (10059)` | streams not created yet | §10.1 first; pause with `suspend: true` meanwhile |
| `kubectl wait` timed out on the backup job | it failed (wait waits only for success) | read the log right after creating the job |
| Key backup of 245 bytes | `tar` run outside `_storage/nats` | run from the kit folder; script refuses < 1 KB |
| Prometheus `Pending`: "1 Insufficient cpu, 3 Insufficient memory" | worker-4 had ~170m CPU free | request 100m CPU |
| `exec: "wget": not found` in Prometheus | image has no wget | `promtool query instant` |
| `istio-injection=enabled` but no sidecars | Istio installed by revision, no default | `istio.io/rev=1-28-0` if sidecars are wanted |
| SharePoint folders shown as CJK characters | `filename_encryption = standard` + `base32768` | `filename_encryption = off` (contents still encrypted) |
| `rclone authorize`: `xdg-open` not found | no browser on ${ADMIN_HOST} | SSH tunnel to port 53682 |
| `zsh: no matches found` | zsh globbing `[*]` or a missing file pattern | quote arguments; `cd` to the right folder |

---

## 15. Still to do

| Item | Who / where |
| --- | --- |
| Public DNS `${ZC8_HOST}` → Kong `${INGRESS_LB_IP}` (and NAT for 4222 only if raw TCP is offered) | network team |
| Renew `*.${DOMAIN}` before **Dec 27 2026**: Kong + `renew-public-cert.sh` for NATS | admin |
| Find what added `bind` to CoreDNS; remove old Kubespray DNS settings for `${NATS_HOST}` (`grep -rnE 'coredns_rewrite_block\|nodelocaldns_external_zones\|coredns_external_zones\|nats\.<your-domain>' <inventory>`) | admin |
| Lower "latest base backup" threshold in `pg-healthcheck.sh` from 8 to 2 days | admin |
| Apply `pg-podmonitor.yaml` (check pod labels first) | admin |
| Grafana: "Ops" organization, data source `http://kps-prometheus.monitoring.svc:9090`, dashboards 1860, 2279, 15757, 20417 | admin |
| Backup-chain alert rules (the e-mail receiver is done: monitoring runbook §6) | admin |
| Ceph and Kong metrics (Rook `monitoring.enabled`, Kong Prometheus plugin) | admin |
| INGEST switch: `_storage/nats/CHANGES-2026-11-ingest.md` (stream swap, new `nsc` permissions, new creds) | when zc8 services deploy |
| zc8 services: `nats-auth` callout, parser, adapters, upload, dispatcher, outputs ([NATS design](/docs/engineering/nats-design/) in the zc8 repo) | development |
| Restore tests every 3 months: Postgres, NATS GAPS, NATS keys, from SharePoint | admin |
| Garage redundancy (more nodes) or larger disk; then raise `retentionPolicy` | later |

---

## 16. Secrets inventory

| Secret | Where | Needed to |
| --- | --- | --- |
| age private key (`AGE-SECRET-KEY-1…`) | password manager only | open NATS key backups |
| `spc` password + salt | password manager (+ obscured in ${ADMIN_HOST}'s `rclone.conf`) | read the off-site copy |
| Garage `rpc_secret` | password manager + `/etc/garage.toml` | rebuild Garage |
| NATS `.nsc/`, `out/` | ${ADMIN_HOST} `_storage/nats` (+ encrypted backups) | manage NATS accounts and users |
| SharePoint token | ${ADMIN_HOST} `~/.config/rclone/rclone.conf` | off-site uploads (sign in again if revoked) |
| Garage keys `pg-backup-key`, `nats-backup-key`, `offsite-reader` | Kubernetes Secrets / `~/.config/offsite-backup.env` | backups |
| Postgres passwords | Kubernetes Secrets + password manager | applications |
| `*.${DOMAIN}` private key | Kong's Secret, `nats/nats-public-tls`; extracted files shredded | public TLS |

Never in Git: `.nsc/`, `out/*` (except `values-auth.yaml`), `backups/`, logs, `.env`
files, certificate keys. Check with `git status --short` before every commit.

---

## 17. Another instance (cloud or fresh cluster)

| Piece | ${DOMAIN} | Elsewhere (e.g. zc8.io behind Cloudflare, AWS) |
| --- | --- | --- |
| Storage | Ceph pools per service | provider block storage (`gp3`…): set the StorageClass in the values; drop the pool files |
| Backup target | Garage on ${ADMIN_HOST} | any S3 (AWS S3, R2, B2): change endpoint, bucket, Secret |
| Off-site | SharePoint via rclone | second region / bucket replication with versioning or object lock |
| Postgres | CNPG as above | same; size resources to nodes |
| NATS auth | operator on ${ADMIN_HOST} | **a new operator per instance**; never share keys |
| Public TLS | `*.${DOMAIN}` by hand | cert-manager + Let's Encrypt into `nats-public-tls`, or wss only |
| Public access | Kong: wss on 443 + passthrough on 4222 | Cloudflare proxies `wss://<host>/nats`; raw TCP only via a DNS-only name (e.g. `nats.zc8.io`) on a TCP load balancer |
| Monitoring | kube-prometheus-stack | same chart or managed Prometheus; keep the PodMonitors |

Order on a fresh cluster: §1 → §2 → §3 → §4 → §5 → §6 → §7 → §8 → §9 → §10 → §11 → §12,
then §13's checks.

---

## 18. File index

| File | Section | Purpose |
| --- | --- | --- |
| `_storage/pg-pool/pg-storage.yaml` | 3 | Ceph pool `pg-pool` + StorageClass |
| `_storage/pg-pool/pg-objectstore.yaml` | 6.1 | Barman ObjectStore → Garage |
| `_storage/pg-pool/pg-cluster.yaml` | 6.2 | Postgres cluster `pg-main` + roles |
| `_storage/pg-pool/pg-scheduled-backup.yaml` | 6.3 | daily base backup `pg-main-daily` |
| `_storage/pg-pool/pg-pooler.yaml` | 6.4 | PgBouncer pooler |
| `_storage/pg-pool/pg-db-*.yaml` | 6.5 | databases |
| `_storage/pg-pool/pg-restore-test.yaml` | 6.6 | restore test cluster |
| `_storage/pg-pool/pg-podmonitor.yaml` | 15 | Postgres metrics (to apply) |
| `_storage/pg-pool/pg-healthcheck.sh` | 12 | Postgres health check |
| `_monitoring/00-monitoring-storage.yaml` | 3 | Ceph pool `monitoring-pool` + StorageClass |
| `_monitoring/values-kps.yaml` | 7 | kube-prometheus-stack values |
| `_storage/nats/00-nats-storage.yaml` | 3 | Ceph pool `nats-pool` + StorageClass |
| `_storage/nats/01-bootstrap-auth.sh` | 8.2 | operator, accounts, keys, users |
| `_storage/nats/02-tls.yaml` | 8.3 | internal CA + server certificate |
| `_storage/nats/renew-public-cert.sh` | 8.3 | load/renew `*.${DOMAIN}` for NATS |
| `_storage/nats/values-nats.yaml` | 8.4 | NATS Helm values |
| `_storage/nats/04-kong-helm-values.yaml` | 9.1 | Kong stream listener + GatewayAlpha |
| `_storage/nats/04-kong-gateway-update.sh` | 9.2 | `nats-tcp` listener |
| `_storage/nats/04-kong-routes.yaml` | 9.3 | TLSRoute, HTTPRoute `/nats`, ReferenceGrant |
| `_storage/nats/03-streams.sh` | 10.1 | streams and KV |
| `_storage/nats/05-networkpolicy.yaml` | 10.2 | NATS network policy |
| `_storage/nats/06-backup.yaml` | 10.4 | nightly NATS backup CronJob |
| `_storage/nats/nats-healthcheck.sh` | 10.7 | NATS health check |
| `_storage/nats/CHANGES-2026-11-ingest.md` | 10.1 | pending INGEST switch |
| `_storage/nats/test/`, `reference/` | — | local 3-node rehearsal and permission tests; reference auth callout |
| `_storage/offsite/offsite-backup.sh` | 11 | off-site copy + key backups |
| `_storage/logs/logrotate.conf` | 12 | log rotation |
| `_storage/.gitignore` | 12 | keeps secrets and logs out of Git |

Older kit files no longer used (delete if present): `00-storageclass.sh`,
`02-streams.sh` (now `03-streams.sh`), `03-verify.sh`, `04-external-service.yaml`,
`04-kong-listeners.json`, `07-haproxy-nats.cfg`.

**Not in the docs package (`k8s-docs.zip`); keep the copies on ${ADMIN_HOST}**, which are the
ones the cluster runs: the Postgres YAML except `pg-scheduled-backup.yaml` and
`pg-podmonitor.yaml`, `pg-healthcheck.sh`, `values-nats.yaml` (or export the deployed
values: `helm get values nats -n nats -o yaml`), `nats-healthcheck.sh`,
`renew-public-cert.sh`, the three `04-kong-*` files, and the NATS `test/` folder.
