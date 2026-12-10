---
title: "Monitoring (kube-prometheus-stack)"
description: "The Prometheus runbook: storage, Helm values, 7-day retention, alerts by email, Grafana, upgrades, troubleshooting."
---

:::tip[Files for this page]
Served at `$DOCS/files/kubernetes/monitoring/` ([all files](/docs/reference/files/)). Load your [site values](/docs/production/kubernetes/site-values/) once; `zc8_fetch kubernetes/monitoring` downloads this folder with them filled in, and `kubectl apply -f` lines below already point at the served files.
:::

Metrics for the whole cluster: nodes, Kubernetes, CoreDNS, NATS, and next Postgres, Ceph
and Kong. Prometheus collects numbers every 30 seconds and keeps 7 days; Grafana shows
them; Alertmanager e-mails when something breaks.

**Status (Dec 2026):** installed — chart `kube-prometheus-stack` **92.21.2**, release
`kps`, namespace `monitoring`. All default jobs up, NATS scraped, 7 days of data, alerts by
e-mail (§6). Not done yet: Grafana Ops organization, Postgres/Ceph/Kong scraping.

`k8s/` = `${K8S_DIR}`; this
folder is `k8s/_monitoring`, filled from the [served files](/docs/reference/files/) with
`zc8_fetch kubernetes/monitoring`.

**Before installing or upgrading, run `check-cluster.sh`** (read-only): nodes, where Rook's RBD
driver runs, Ceph free space and pools, storage classes, what monitoring already exists, and the
CPU/memory already requested on each worker.

## Contents

1. [What runs where, and why](#1-what-runs-where-and-why)
2. [Install](#2-install) (2.3: seven days of data, space back to Ceph)
3. [Check](#3-check)
4. [What is scraped](#4-what-is-scraped)
5. [Viewing the data](#5-viewing-the-data)
6. [Alerts: who gets notified](#6-alerts-who-gets-notified) (5.3: alerts in Grafana)
7. [Upgrades](#7-upgrades)
8. [Troubleshooting](#8-troubleshooting)
9. [Another instance: cloud or a fresh cluster](#9-another-instance-cloud-or-a-fresh-cluster)
10. [File index](#10-file-index)

---

## 1. What runs where, and why

| Component | Where | Resources (request / limit) |
| --- | --- | --- |
| Prometheus `prometheus-kps-prometheus-0` | `monitoring`, prefers `k8s-worker-4` | 100m CPU, 1Gi / 2Gi memory; 10Gi Ceph volume |
| Alertmanager `alertmanager-kps-alertmanager-0` | same | 10m, 48Mi / 128Mi |
| Prometheus Operator `kps-operator` | same | 50m, 96Mi / 256Mi |
| kube-state-metrics | same | 20m, 64Mi / 256Mi |
| node-exporter (DaemonSet) | every node, control planes included | 10m, 32Mi / 64Mi |
| Grafana | **not installed here** — the existing `grafana-prod` in `prod-monitoring` reads Prometheus | — |

**Why the `monitoring` namespace, not `prod-monitoring`.** `prod-monitoring` holds the
product: the public IoT Grafana at `${GRAFANA_HOST}`, embedded in other sites. Cluster
metrics are operations data. Separate namespaces let each be upgraded or reinstalled
without touching the other; Grafana still reads Prometheus across namespaces by Service
name, and a separate Grafana organization keeps the ops dashboards off the public site.

**Why worker-4.** Workers 1–3 hold the Ceph disks (one OSD each) and carry Ceph, Postgres and
NATS: 89–96% of their memory is requested (checked Dec 1, 2026). Worker-4 has ~64% memory
requested but little CPU left to request (1340m of 1400m), hence Prometheus's 100m CPU request
(it uses idle CPU beyond it). The values *prefer* worker-4 without requiring it. Worker-4 has no
Ceph disks, but mounts Ceph RBD volumes over the network like any node -- Prometheus has run
there since Nov 2026, as has NATS's `nats-1`.

**Size.** 7 days of data (§2.3; until Dec 2026: 15 days / 8 GB, which filled ~9.6 GiB of the pool).
The 10Gi volume is only a ceiling: Ceph RBD is thin-provisioned, and with the `discard` mount option
it gets deleted blocks back, so the pool holds what Prometheus actually keeps (~6-6.5 GiB expected for 7 days).
A volume can't shrink in Kubernetes (a smaller one = deleting this one and its metrics), and doesn't
need to. Pool quota: 20Gi -> 12Gi, then 9Gi once the data has shrunk. `check-cluster.sh` prints the
real TSDB size and series count.

**Kubespray specifics.** etcd, kube-scheduler, kube-controller-manager and kube-proxy
expose metrics only on `127.0.0.1` of each node, so the values turn those jobs and their
alert rules off rather than raising permanent false alarms.

## 2. Install

### 2.1 Storage

Its own Ceph pool, like `pg-pool` and `nats-pool`: 2 copies (metrics can be collected
again), hard quota 12Gi (the 10Gi volume + 2Gi; was 20Gi until Dec 1, 2026).

```bash
kubectl apply -f "$DOCS/files/kubernetes/monitoring/00-monitoring-storage.yaml"
kubectl -n rook-ceph get cephblockpool monitoring-pool      # PHASE: Ready
```

### 2.2 Helm

```bash
helm repo add prometheus-community https://prometheus-community.github.io/helm-charts
helm repo update
helm search repo prometheus-community/kube-prometheus-stack --versions | head -3

helm upgrade --install kps prometheus-community/kube-prometheus-stack -n monitoring \
  --create-namespace --version 92.21.2 -f values-kps.yaml --wait --timeout 10m
```

What `values-kps.yaml` sets:

| Setting | Value | Why |
| --- | --- | --- |
| `fullnameOverride` | `kps` | short names: `kps-prometheus`, `kps-operator` |
| `crds.upgradeJob.enabled` | `true` (busybox pinned `1.37.0`) | Helm never updates CRDs; this pre-upgrade job does, so upgrades need no manual CRD step |
| `grafana.enabled` | `false` | `grafana-prod` already exists |
| `kubeEtcd`, `kubeScheduler`, `kubeControllerManager`, `kubeProxy` | off (with their rules) | not reachable on Kubespray (§1) |
| `*SelectorNilUsesHelmValues` | `false` | pick up ServiceMonitors/PodMonitors/rules from **every** namespace and chart |
| `retention` / `retentionSize` | `7d` / `7GB` | a week of history (was 15d / 8GB); 5GB was too small: it cut history to ~5.6 days (§2.3) |
| `scrapeInterval` | `30s` | enough for ops; halves storage vs 15s |
| affinity | prefer `k8s-worker-4` | §1 |

### 2.3 Seven days of data, space back to Ceph (Dec 2026)

From 15 days / 8 GB to **7 days**, and the freed blocks returned to the Ceph pool (other apps use
it too). The order matters: the volume must be mounted with `discard` **before** old data is
deleted, or the space stays allocated in Ceph. Nothing is lost but metrics older than 7 days.
Prometheus restarts twice (a gap of about a minute each time).

```bash
cd k8s/_monitoring
PV=$(kubectl -n monitoring get pvc prometheus-kps-prometheus-db-prometheus-kps-prometheus-0 -o jsonpath='{.spec.volumeName}')
q() { kubectl -n monitoring exec sts/prometheus-kps-prometheus -c prometheus -- promtool query instant http://localhost:9090 "$1" 2>/dev/null | sed -E 's/.*=> //' | head -1; }
ceph() { kubectl -n rook-ceph exec deploy/rook-ceph-tools -- ceph "$@"; }

# 0. Before: what is stored now (write these down)
ceph df | grep -E 'POOL|monitoring'
echo "blocks $(q prometheus_tsdb_storage_blocks_bytes) wal $(q prometheus_tsdb_wal_storage_size_bytes) days $(q '(time() - prometheus_tsdb_lowest_timestamp_seconds) / 86400')"

# 1. discard on the existing volume (PV mount options are editable), then remount it
kubectl patch pv "$PV" --type merge -p '{"spec":{"mountOptions":["discard"]}}'
kubectl -n monitoring delete pod prometheus-kps-prometheus-0
kubectl -n monitoring wait --for=condition=Ready pod/prometheus-kps-prometheus-0 --timeout=5m
kubectl get pv "$PV" -o jsonpath='{.spec.mountOptions}{"\n"}'                 # ["discard"]

# 2. the StorageClass gets discard too, for volumes created later (its fields are immutable:
#    delete + apply; existing volumes are not affected). Same apply keeps the pool quota at 12Gi.
kubectl delete storageclass rook-ceph-block-monitoring
kubectl apply -f "$DOCS/files/kubernetes/monitoring/00-monitoring-storage.yaml"
kubectl get storageclass rook-ceph-block-monitoring -o jsonpath='{.mountOptions}{"\n"}'   # ["discard"]

# 3. 7 days (values-kps.yaml: retention 7d, retentionSize 7GB)
helm -n monitoring get values kps > /tmp/kps-before.yaml          # to roll back: helm upgrade ... -f /tmp/kps-before.yaml
helm upgrade kps prometheus-community/kube-prometheus-stack -n monitoring --version 92.21.2 -f <(curl -fsSL "$DOCS/files/kubernetes/monitoring/values-kps.yaml" | envsubst "$SITE_VARS") --wait --timeout 10m
kubectl -n monitoring get prometheus kps-prometheus -o jsonpath='{.spec.retention} {.spec.retentionSize}{"\n"}'   # 7d 7GB
# Prometheus deletes blocks older than 7 days on its next compaction (within ~2 h, usually sooner):
echo "days $(q '(time() - prometheus_tsdb_lowest_timestamp_seconds) / 86400') blocks $(q prometheus_tsdb_storage_blocks_bytes)"

# 4. blocks freed before step 1 are still allocated in Ceph: trim them once, on the node that
#    mounts the volume (worker-4 today). fstrim is safe; -a trims every mounted filesystem.
NODE=$(kubectl -n monitoring get pod prometheus-kps-prometheus-0 -o jsonpath='{.spec.nodeName}')
ssh "$NODE" 'sudo fstrim -av'
ceph df | grep -E 'POOL|monitoring'                                # STORED should drop to ~6-6.5 GiB

# 5. only when STORED is below ~7 GiB: lower the pool quota to 9Gi (edit maxSize in
#    00-monitoring-storage.yaml to 9Gi, then:)
kubectl apply -f "$DOCS/files/kubernetes/monitoring/00-monitoring-storage.yaml"
ceph df detail | grep -E 'POOL|monitoring'                         # QUOTA BYTES 7 GiB
ceph health                                                        # HEALTH_OK (no POOL_FULL)
```

If `ceph health` reports a full pool after step 5, set `maxSize` back to `12Gi` and apply again:
Prometheus writes resume as soon as the quota is above what is stored.

## 3. Check

Full review against this folder's files (read-only; OK / DIFF / WARN per item, each DIFF names the
§2.3 step that fixes it): Helm release, the Prometheus spec and the flags it really runs with, PVC/PV
and the mount inside the pod (discard), StorageClass, Ceph pool quota vs stored, placement, restarts,
days of history, memory vs limit, scrape targets, firing alerts, `helm diff` if the plugin is there,
Alertmanager receivers, and cluster hygiene (pods not ready, `:latest` images, Released PVs that still hold
Ceph space, unmounted PVCs, the Dec 2026 cleanup, Ceph pools):

```bash
bash verify-kps.sh 2>&1 | tee verify.txt
```

Quick look by hand:

```bash
kubectl -n monitoring get pods -o wide        # all Running; node-exporter on all 7 nodes
kubectl -n monitoring get pvc                 # 10Gi Bound on rook-ceph-block-monitoring

# every scrape job: 1 = all its targets up
kubectl -n monitoring exec sts/prometheus-kps-prometheus -c prometheus -- \
  promtool query instant http://localhost:9090 'sum by (job) (up) / count by (job) (up)'
```

The Prometheus image has no `wget`/`curl`; `promtool query instant` is the way to query
from inside. First result on this cluster: `apiserver`, `coredns`, `kubelet`,
`kube-state-metrics`, `node-exporter`, `kps-prometheus`, `kps-operator`,
`kps-alertmanager`, `nats/nats` — all `1`.

## 4. What is scraped

| Source | How | Status |
| --- | --- | --- |
| Nodes (CPU, memory, disk, network) | node-exporter | running |
| Kubernetes objects (pods, restarts, Pending, PVCs) | kube-state-metrics, kubelet/cAdvisor | running |
| CoreDNS | ServiceMonitor from the chart | running (an outage like Nov 5's now shows here) |
| NATS (3 servers) | PodMonitor from the NATS chart (`promExporter.podMonitor.enabled`) | running — `k8s/_storage/nats/README.md` §17.2 |
| Postgres `pg-main` + pooler | `k8s/_storage/pg-pool/pg-podmonitor.yaml` | to apply — `pg-pool/README.md` §18 |
| Ceph | Rook: `monitoring.enabled: true` in the CephCluster (creates a ServiceMonitor for the mgr) | to do |
| Kong | Kong's Prometheus plugin + `serviceMonitor.enabled` in the `kong-ingress` release | to do (Helm upgrade of Kong, with `helm diff` first) |

The NATS namespace's NetworkPolicy already lets `monitoring` reach ports 7777/8222. Any
other namespace with a default-deny policy needs the same allowance for Prometheus.

## 5. Viewing the data

### 5.1 In Grafana (`grafana-prod`, ${GRAFANA_HOST})

1. **Ops organization:** Administration → General → Organizations → New org `Ops`; switch to
   it (avatar menu). The public IoT dashboards stay in the original organization.
2. **Data source** (in Ops): Connections → Data sources → Add → Prometheus, URL
   `http://kps-prometheus.monitoring.svc:9090` → Save & test.
3. **Dashboards** (Dashboards → New → Import, by ID): `1860` Node Exporter Full, `2279`
   NATS Server, `15757` Kubernetes views, `20417` CloudNativePG (after the Postgres
   PodMonitor).

If "Save & test" can't connect, look for a NetworkPolicy in `prod-monitoring` or
`monitoring` blocking egress/ingress.

### 5.2 Prometheus's own page (quick look, no Grafana)

```bash
kubectl -n monitoring port-forward svc/kps-prometheus 9090:9090          # on ${ADMIN_HOST}
ssh -L 9090:127.0.0.1:9090 ${ADMIN_USER}@${ADMIN_HOST_IP}                    # on the laptop
# browse http://localhost:9090 → Status → Targets, or query nats_varz_connections
```

### 5.3 Alerts in Grafana

In `grafana-prod`'s Ops organization: Connections → Data sources → Add → **Alertmanager**,
implementation *Prometheus*, URL `http://kps-alertmanager.monitoring.svc:9093`. Alerting → Alert
rules / Silences then show Alertmanager's alerts and let you silence one during maintenance. Don't
create Grafana-managed alert rules as well: one path (Prometheus rules → Alertmanager) keeps every
notification in one place.

## 6. Alerts: who gets notified

The chart's rules (node down, disk filling, pod crash-looping, PVC almost full, …) fire into
Alertmanager, but until a **receiver** is configured nobody hears about them (`verify-kps.sh` §13
warns). One alert path for everything: the cluster's rules and, once zc8 runs here with
`monitoring.rules: true`, zc8's own 11 (`deploy/helm/zc8/files/rules.yml`) go through this same
Alertmanager. Grafana only shows them (§5.3); it doesn't send its own.

A receiver is a channel: `email_configs` (SMTP), `msteamsv2_configs` (Teams), `telegram_configs`,
`webhook_configs` (any HTTP endpoint), Slack, Discord.

**This cluster: email to ${ALERT_EMAIL_TO}**, sent by the mailbox Grafana (`grafana-prod`,
prod-monitoring) already uses: `${SMTP_USER}` on `smtp.office365.com:587` (STARTTLS + login;
`values-kps.yaml`, `alertmanager.config`). Microsoft 365 requires From = that mailbox. More people:
more `to:` lines.

**The password never goes in the file or the terminal.** Alertmanager can only mount Secrets in its
own namespace, so copy the one key from Grafana's Secret into `monitoring/alertmanager-smtp`, piped,
never printed:

```bash
kubectl -n prod-monitoring get secret | grep -i grafana          # the Secret with SMTP_USER / SMTP_PASSWORD
GS=<that-secret-name>
kubectl -n prod-monitoring get secret "$GS" -o jsonpath='{.data.SMTP_PASSWORD}' | base64 -d \
  | kubectl -n monitoring create secret generic alertmanager-smtp --from-file=password=/dev/stdin
kubectl -n monitoring get secret alertmanager-smtp -o jsonpath='{.data.password}' | wc -c   # > 0, not shown
```

When the mailbox password is rotated, both Secrets change: re-run the copy with
`kubectl -n monitoring delete secret alertmanager-smtp` first. Alertmanager re-reads the file on each send.

Apply and test:

```bash
helm upgrade kps prometheus-community/kube-prometheus-stack -n monitoring --version 92.21.2 -f <(curl -fsSL "$DOCS/files/kubernetes/monitoring/values-kps.yaml" | envsubst "$SITE_VARS")
kubectl -n monitoring rollout status sts/alertmanager-kps-alertmanager      # restarts once to mount the Secret
kubectl -n monitoring exec alertmanager-kps-alertmanager-0 -c alertmanager -- \
  amtool --alertmanager.url=http://localhost:9093 config routes          # null (Watchdog), email
kubectl -n monitoring exec alertmanager-kps-alertmanager-0 -c alertmanager -- \
  amtool --alertmanager.url=http://localhost:9093 alert add ZC8TestAlert severity=warning namespace=monitoring \
  --annotation='summary="test from ${ADMIN_HOST}"'                               # email in ~1 min; "resolved" ~5 min later
kubectl -n monitoring logs alertmanager-kps-alertmanager-0 -c alertmanager --since=5m | grep -i -E 'notify|error'
bash verify-kps.sh | sed -n '/=== 13/,/=== 14/p'                          # OK receivers: email
```

If it doesn't arrive:

| Log line | Cause | Fix |
| --- | --- | --- |
| `open /etc/alertmanager/secrets/...: no such file` | Secret missing or `alertmanagerSpec.secrets` not applied | create the Secret, `helm upgrade` again |
| `535 5.7.139 Authentication unsuccessful` | wrong password, or SMTP AUTH disabled for the mailbox | check Grafana still sends; IT re-enables SMTP AUTH on ${SMTP_USER} |
| `554 5.2.252 SendAsDenied` | `smtp_from` is not the mailbox | keep From = ${SMTP_USER} |
| `dial tcp ...:587: i/o timeout` | outbound 587 blocked from the node | same egress as Grafana's pod: compare nodes / network policies |

**Without a password (fallback): Microsoft 365 direct send.** To the tenant's MX
(`dig MX ${DOMAIN}`, e.g. `<tenant>.mail.protection.outlook.com:25`, no login), only for @${DOMAIN}
recipients, from an egress IP listed in ${DOMAIN}'s SPF (`dig TXT ${DOMAIN}`), with outbound port 25 open.
Replace the four `smtp_smarthost`/`smtp_auth_*` lines with `smtp_smarthost: <that MX>:25` and drop
`alertmanagerSpec.secrets`.

**zc8's own email is separate**: invitations, Alerts-app notifications and report deliveries are sent by
apps/api with the platform's mail settings (/admin > Settings > Mail: `mail.host`, `mail.user`,
`mail.password`, `mail.from`, D61), which can point at the same mailbox. Cluster alerts stay in
Alertmanager on purpose: they must arrive when zc8 itself is down.

Still to write: rules for the backup chain (NATS backup job failed, no Postgres base backup in 26 h).

## 7. Upgrades

```bash
helm repo update
helm search repo prometheus-community/kube-prometheus-stack --versions | head -3
# read the chart's UPGRADE.md for every major version crossed
helm diff upgrade kps prometheus-community/kube-prometheus-stack -n monitoring \
  --version <new> -f values-kps.yaml
helm upgrade kps prometheus-community/kube-prometheus-stack -n monitoring \
  --version <new> -f values-kps.yaml --wait --timeout 10m
```

Update `--version` in this README and the header of `values-kps.yaml` in the same commit.
Metrics survive upgrades (the volume stays).

## 8. Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| `prometheus-kps-prometheus-0` Pending, PVC Pending "waiting for pod to be scheduled" | no node with the requested CPU/memory ("1 Insufficient cpu, 3 Insufficient memory") — the PVC waits for the pod (`WaitForFirstConsumer`) | lower the request (here CPU 200m → 100m), `helm diff`, `helm upgrade` |
| `exec: "wget": executable file not found` | Prometheus image has no wget | `promtool query instant http://localhost:9090 '<query>'` |
| `up{namespace="nats"}` empty | no PodMonitor yet, or NetworkPolicy blocks 7777 | `nats/README.md` §17.2, §10 |
| A namespace's targets missing | PodMonitor/ServiceMonitor labels don't match the pods | `kubectl get pods --show-labels`; fix the selector |
| `helm upgrade` of another chart fails: no matches for kind `PodMonitor`/`ServiceMonitor` | this stack not installed (CRDs missing) | install it first, or disable that chart's monitor |
| Worker-4 down: Prometheus Pending elsewhere | workers 1–3 nearly fully requested (memory) | free capacity, or accept a gap; metrics on the Ceph volume are kept |

## 9. Another instance: cloud or a fresh cluster

Same chart and values; change the StorageClass in `storageSpec` (drop
`00-monitoring-storage.yaml` without Ceph), replace the worker affinities with that cluster's nodes, and re-enable
`kubeEtcd`/`kubeScheduler`/`kubeControllerManager`/`kubeProxy` where they're reachable
(or off on managed Kubernetes, where the provider runs them). A managed Prometheus (e.g.
Amazon Managed Service for Prometheus, Grafana Cloud) works too — keep the
PodMonitors/ServiceMonitors so the same targets are scraped.

## 10. File index

| File | Purpose |
| --- | --- |
| `00-monitoring-storage.yaml` | Ceph pool `monitoring-pool` (size 2, 12Gi quota) + StorageClass `rook-ceph-block-monitoring` |
| `check-cluster.sh` | Read-only pre-install check (nodes, RBD driver, Ceph space, pools, existing monitoring, requests per worker) |
| `verify-kps.sh` | Read-only review of the running release against these files (§3) |
| `values-kps.yaml` | Helm values for release `kps` (chart 92.21.2) |
