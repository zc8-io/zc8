---
title: "PostgreSQL (CloudNativePG)"
description: "The pg-pool runbook: Ceph pool, operators, Garage backups, the 3-instance cluster, pooler, failover and restore tests, health checks."
---

:::tip[Files for this page]
Served at `$DOCS/files/kubernetes/postgres/` ([all files](/docs/reference/files/)). Load your [site values](/docs/production/kubernetes/site-values/) once; `zc8_fetch kubernetes/postgres` downloads this folder with them filled in, and `kubectl apply -f` lines below already point at the served files.
:::

Tutorial and runbook for the `pg-main` PostgreSQL cluster: installation, backups,
databases and users, application access, health checks and the fixes applied to
the Kubernetes nodes along the way. Every value below is the one in use on this
cluster.

**Where things live** (on `${ADMIN_HOST}`, the admin and backup host;
`k8s/` = `${K8S_DIR}`):

| Path | Content |
| --- | --- |
| `k8s/_storage/pg-pool/` | this runbook, the YAML files and `pg-healthcheck.sh` — in Git |
| `k8s/_storage/offsite/` | nightly Garage → SharePoint copy (`../offsite/README.md`) |
| `k8s/_storage/logs/` | logs of the nightly jobs (`../README.md`) |
| `k8s/_storage/nats/` | the NATS runbook, same storage and backup pattern |
| `k8s/_monitoring/` | Prometheus (`../../_monitoring/README.md`) |

## Contents

1. [Architecture](#1-architecture)
2. [Prerequisites and health checks](#2-prerequisites-and-health-checks)
3. [Storage: Ceph pool and StorageClass](#3-storage-ceph-pool-and-storageclass)
4. [Operators: cert-manager, CloudNativePG, Barman Cloud plugin](#4-operators)
5. [Backup target: Garage on the backup host](#5-backup-target-garage-on-the-backup-host)
6. [Connect the cluster to Garage](#6-connect-the-cluster-to-garage)
7. [Create the Postgres cluster](#7-create-the-postgres-cluster)
8. [Scheduled backups](#8-scheduled-backups)
9. [Connection pooler](#9-connection-pooler)
10. [Failover and restore tests](#10-failover-and-restore-tests)
11. [Databases and users](#11-databases-and-users)
12. [Loading data](#12-loading-data)
13. [Connecting applications and tools](#13-connecting-applications-and-tools)
14. [Health check](#14-health-check)
15. [Node maintenance: time sync and disk space](#15-node-maintenance-time-sync-and-disk-space)
16. [Troubleshooting and lessons learned](#16-troubleshooting-and-lessons-learned)
17. [File index](#17-file-index)
18. [Off-site copy and monitoring](#18-off-site-copy-and-monitoring)
19. [Another instance: cloud or a fresh cluster](#19-another-instance-cloud-or-a-fresh-cluster)

---

## 1. Architecture

| Component | Runs on | Purpose |
| --- | --- | --- |
| CloudNativePG operator (1.30) | Kubernetes, `cnpg-system` | Manages Postgres instances, failover, backups |
| Barman Cloud plugin | Kubernetes, `cnpg-system` | Ships WAL and base backups to S3 |
| Postgres cluster `pg-main` (PostgreSQL 18) | Kubernetes, `postgres`, one instance per worker | Primary + 2 replicas, synchronous replication |
| PgBouncer pooler `pg-main-pooler-rw` | Kubernetes, `postgres` | Connection pooling for applications |
| Ceph pool `pg-pool` (size 2) | Rook-Ceph 1.19 | Postgres volumes |
| Garage | `${ADMIN_HOST}` (`${ADMIN_HOST_IP}`, Linux backup host, outside the cluster) | S3-compatible backup target |
| SharePoint `${OFFSITE_FOLDER}` | Microsoft 365 | Encrypted off-site copy of Garage, nightly (§18) |
| Prometheus (`kube-prometheus-stack`) | Kubernetes, `monitoring` | Metrics; Postgres scraping via `pg-podmonitor.yaml` (§18) |

**Nodes** (subnet `${NODE_SUBNET}`):

| Node | IP | Role |
| --- | --- | --- |
| k8s-control-plane-1 | ${CP1_IP} | control plane, cluster time source |
| k8s-control-plane-2 | ${CP2_IP} | control plane |
| k8s-control-plane-3 | ${CP3_IP} | control plane |
| k8s-worker-1 | ${WORKER1_IP} | worker, Ceph OSD + mon.b |
| k8s-worker-2 | ${WORKER2_IP} | worker, Ceph OSD + mon.c |
| k8s-worker-3 | ${WORKER3_IP} | worker, Ceph OSD + mon.a |
| k8s-worker-4 | ${WORKER4_IP} | worker |

**Sizing.** Each Postgres instance has a 5Gi data volume and a 2Gi WAL volume.
Three instances on a size-2 Ceph pool use at most 42GB of raw Ceph out of 120GB;
RBD is thin-provisioned, so real use is only what Postgres writes.

**Backups.** A daily base backup plus continuous WAL archiving to Garage gives
point-in-time recovery to any moment of the last 7 days; an encrypted copy goes to
SharePoint every night and is kept there 30 days.

```
pg-main ─WAL, continuous────────┐
        ─base backup, daily 20:00┴─▶ Garage pg-backups (7 days) ─00:00─▶ SharePoint spc:pg-backups (30 days)
```

---

## 2. Prerequisites and health checks

Tools on the admin machine: `kubectl` (cluster admin), `helm`, `krew`, `jq`.
The backup host needs Docker.

```bash
kubectl -n rook-ceph exec -it deploy/rook-ceph-tools -- ceph status   # expect HEALTH_OK
kubectl -n rook-ceph exec -it deploy/rook-ceph-tools -- ceph df
uname -r      # on each worker; kernel >= 5.4 allows full RBD features
```

> **zsh users:** quote any argument containing `[*]`, for example
> `-o 'custom-columns=...'`, or zsh tries to expand it as a filename pattern.

---

## 3. Storage: Ceph pool and StorageClass

Postgres replicates its own data 3 times, so its Ceph pool only keeps 2 copies.

**`pg-storage.yaml`**

```yaml file=kubernetes/postgres/pg-storage.yaml
```

- `Retain` keeps the data if a PVC or the cluster is deleted by mistake.
- `ext4`, not `xfs`: xfs can deadlock when pods run on the same nodes as the OSDs.
- `WaitForFirstConsumer` creates a volume only after its pod is scheduled, so a
  PVC in `Pending` while its pod is unscheduled is normal.

```bash
kubectl apply -f "$DOCS/files/kubernetes/postgres/pg-storage.yaml"
kubectl -n rook-ceph get cephblockpool pg-pool    # PHASE: Ready
```

### Removing a retained volume

With `Retain`, deleting a PVC leaves the PV (`Released`) and the Ceph image.
Remove both deliberately:

```bash
PV=<pv-name>
IMG=$(kubectl get pv $PV -o jsonpath='{.spec.csi.volumeAttributes.imageName}')
echo $IMG                                   # must print csi-vol-...
kubectl delete pv $PV
kubectl -n rook-ceph exec -it deploy/rook-ceph-tools -- rbd rm pg-pool/$IMG
```

`rbd ls pg-pool` should list exactly six images: data + WAL for the three
`pg-main` instances.

---

## 4. Operators

### cert-manager (required by the Barman Cloud plugin)

```bash
helm repo add jetstack https://charts.jetstack.io
helm upgrade --install cert-manager jetstack/cert-manager \
  --namespace cert-manager --create-namespace --set crds.enabled=true
```

### CloudNativePG

```bash
helm repo add cnpg https://cloudnative-pg.github.io/charts
helm repo update
helm upgrade --install cnpg cnpg/cloudnative-pg \
  --namespace cnpg-system --create-namespace
kubectl krew install cnpg          # kubectl cnpg plugin
```

### Barman Cloud plugin

Take the manifest URL of the latest release from the
`cloudnative-pg/plugin-barman-cloud` GitHub releases page:

```bash
kubectl apply -f https://github.com/cloudnative-pg/plugin-barman-cloud/releases/download/<VERSION>/manifest.yaml
kubectl -n cnpg-system get pods    # operator and barman-cloud Running
```

---

## 5. Backup target: Garage on the backup host

Garage must stay online: if WAL cannot be archived, it piles up on the 2Gi WAL
volumes, and Postgres stops accepting writes once they fill. All commands in
this section run on `${ADMIN_HOST}`.

> MinIO is not used: its community edition no longer ships binaries or images.

**Storage:**

```bash
sudo mkdir -p /srv/garage/meta /srv/garage/data
```

**`/etc/garage.toml`** (then `sudo chmod 600 /etc/garage.toml`):

```toml
metadata_dir = "/var/lib/garage/meta"
data_dir = "/var/lib/garage/data"
db_engine = "lmdb"
replication_factor = 1
rpc_bind_addr = "127.0.0.1:3901"
rpc_secret = "<output of: openssl rand -hex 32>"

[s3_api]
s3_region = "us-east-1"
api_bind_addr = "[::]:3900"
```

`us-east-1` matches the backup client's default region and avoids signature errors.

**Start Garage** with host networking (Docker's `-p` would bypass `ufw`):

```bash
docker run -d --name garage --restart unless-stopped \
  --network host \
  -v /etc/garage.toml:/etc/garage.toml:ro \
  -v /srv/garage/meta:/var/lib/garage/meta \
  -v /srv/garage/data:/var/lib/garage/data \
  dxflrs/garage:<version>
```

**Initialize node, bucket and key:**

```bash
alias garage="docker exec -ti garage /garage"
garage status                                       # copy the node ID
garage layout assign -z home -c 5G <node-id>
garage layout apply --version 1
garage bucket create pg-backups
garage bucket set-quotas pg-backups --max-size 2GiB # keep below free disk space
garage key create pg-backup-key                     # note Key ID and Secret key
garage bucket allow --read --write --owner pg-backups --key pg-backup-key
```

**Everything Garage holds today:**

| Bucket | Quota | Key | Access | Used by |
| --- | --- | --- | --- | --- |
| `pg-backups` | 2GiB | `pg-backup-key` | read, write, owner | CNPG Barman plugin (§6) |
| `nats-backups` | 512MiB | `nats-backup-key` | read, write, owner | NATS CronJob (`../nats/README.md` §12) |
| `pg-backups`, `nats-backups` | — | `offsite-reader` | **read only** | `offsite-backup.sh` on ${ADMIN_HOST} (§18) |

The layout capacity (5G) must stay above the sum of the quotas. `garage bucket info <bucket>`
lists each bucket's keys and size.

**Firewall** (only the workers may reach the S3 port; the off-site script runs on
${ADMIN_HOST} itself and needs no rule):

```bash
for ip in ${WORKER1_IP} ${WORKER2_IP} ${WORKER3_IP} ${WORKER4_IP}; do
  sudo ufw allow from $ip to any port 3900 proto tcp
done
```

To run `docker` without `sudo` (needed by the health check):
`sudo usermod -aG docker $USER`, then log out and back in.

---

## 6. Connect the cluster to Garage

```bash
kubectl create namespace postgres
kubectl -n postgres create secret generic pg-backup-creds \
  --from-literal=ACCESS_KEY_ID=<garage-key-id> \
  --from-literal=ACCESS_SECRET_KEY=<garage-secret-key>
```

**`pg-objectstore.yaml`** — use the backup host's IP, not a hostname, so the
client uses path-style bucket URLs:

```yaml file=kubernetes/postgres/pg-objectstore.yaml
```

```bash
curl -fsSL "$DOCS/files/kubernetes/postgres/pg-objectstore.yaml" | envsubst "$SITE_VARS" | kubectl apply -f -
```

Raise `retentionPolicy` to `30d` once `/srv/garage` has a larger dedicated disk.

---

## 7. Create the Postgres cluster

**`pg-cluster.yaml`**

```yaml file=kubernetes/postgres/pg-cluster.yaml
```

- `podAntiAffinityType: required` puts each instance on a different worker.
- Synchronous replication: each commit exists on two nodes before it is confirmed.
- No CPU limit, so Postgres can use idle CPU without throttling (QoS shows
  `Burstable`, which is expected).
- The `managed.roles` block is explained in [section 11](#11-databases-and-users).

```bash
kubectl apply -f "$DOCS/files/kubernetes/postgres/pg-cluster.yaml"
kubectl -n postgres get pods -w
kubectl cnpg status pg-main -n postgres
```

Healthy means: 3 ready instances, two standbys `streaming` in `quorum`, and
`Working WAL archiving: OK`.

---

## 8. Scheduled backups

WAL is archived continuously (within minutes of every change), so recovery to any moment
works whatever the base-backup schedule. A **daily** base backup keeps restores short (at
most one day of WAL to replay) and limits what one damaged WAL file can cost. With this
database's size (the whole bucket is ~11 MB) it costs practically nothing.

**`pg-scheduled-backup.yaml`**

```yaml file=kubernetes/postgres/pg-scheduled-backup.yaml
```

```bash
kubectl apply -f "$DOCS/files/kubernetes/postgres/pg-scheduled-backup.yaml"
kubectl -n postgres get scheduledbackups.postgresql.cnpg.io   # pg-main-daily, 0 0 23 * * *
kubectl -n postgres get backups.postgresql.cnpg.io            # newest reaches: completed
```

The time is chosen for the nightly order: Postgres 20:00 → NATS 23:30 → off-site copy
00:00 → health checks 00:30 (`../README.md`).

**From weekly to daily (Nov 2026).** The cluster first ran `pg-main-weekly` (Sundays
03:00). Kubernetes objects can't be renamed, so the daily one is created and the weekly
one deleted:

```bash
kubectl apply -f "$DOCS/files/kubernetes/postgres/pg-scheduled-backup.yaml"
kubectl -n postgres delete scheduledbackups.postgresql.cnpg.io pg-main-weekly
```

With `backupOwnerReference: self`, deleting `pg-main-weekly` also deletes the **`Backup`
objects** it created, so they disappear from `kubectl get backups`. The backup **data in
Garage is not touched** and remains usable: recovery reads the object store directly
(§10), and the ObjectStore's `retentionPolicy` decides when old data goes.

`kubectl cnpg status` shows the recovery window (first and last restorable point).

---

## 9. Connection pooler

**`pg-pooler.yaml`**

```yaml file=kubernetes/postgres/pg-pooler.yaml
```

```bash
kubectl apply -f "$DOCS/files/kubernetes/postgres/pg-pooler.yaml"
```

**Multitenancy rule:** with transaction pooling, set the tenant for row-level
security with `SET LOCAL app.tenant_id = '...'` inside each transaction. A plain
`SET` sticks to the pooled server connection and can leak to the next client.

---

## 10. Failover and restore tests

### Failover

```bash
kubectl cnpg status pg-main -n postgres         # note the primary
kubectl -n postgres delete pod <primary-pod>
kubectl cnpg status pg-main -n postgres         # a standby is promoted in seconds
```

### Restore (repeat every 3 months)

Write a marker row in `pg-main` and force a WAL switch, so the test proves WAL
replay as well as the base backup:

```bash
kubectl cnpg psql pg-main -n postgres -- -d platform -c "
SET ROLE platform;
CREATE TABLE restore_check (id int, note text, created_at timestamptz DEFAULT now());
INSERT INTO restore_check (id, note) VALUES (1, 'hello from pg-main');
RESET ROLE;
SELECT pg_switch_wal();"
```

**`pg-restore-test.yaml`**

```yaml file=kubernetes/postgres/pg-restore-test.yaml
```

```bash
kubectl apply -f "$DOCS/files/kubernetes/postgres/pg-restore-test.yaml"
kubectl cnpg status pg-restore-test -n postgres
kubectl cnpg psql pg-restore-test -n postgres -- -d platform -c 'SELECT * FROM restore_check;'
```

The restore cluster intentionally has no backup configuration of its own. If Garage
itself is lost, first copy the backups back from SharePoint into a new Garage bucket
(`../offsite/README.md`, "Restores"), then restore exactly as above. Clean up:

```bash
kubectl cnpg psql pg-main -n postgres -- -d platform -c 'DROP TABLE restore_check;'
kubectl delete -f pg-restore-test.yaml
# then remove its Released PV and Ceph image (section 3)
```

---

## 11. Databases and users

Databases and users are declared in YAML, so they are recreated automatically if
the cluster is ever rebuilt from these files. Example: user and database `iot`.

**1. Password secret** — the `username` must match the role name exactly:

```bash
NEWPASS=$(openssl rand -base64 24 | tr -d '/+=')
kubectl -n postgres create secret generic pg-iot-user \
  --type=kubernetes.io/basic-auth \
  --from-literal=username=iot \
  --from-literal=password="$NEWPASS" \
  --dry-run=client -o yaml | kubectl apply -f -
kubectl -n postgres label secret pg-iot-user cnpg.io/reload=true --overwrite
echo "$NEWPASS"      # store it in a password manager
```

The `cnpg.io/reload` label makes CNPG apply password changes from the secret
automatically. The same command rotates the password later.

**2. Role** — the `managed.roles` block in `pg-cluster.yaml` (section 7), then:

```bash
kubectl apply -f "$DOCS/files/kubernetes/postgres/pg-cluster.yaml"
kubectl -n postgres get cluster pg-main -o jsonpath='{.status.managedRolesStatus}{"\n"}'
```

`iot` must appear under `reconciled`. Any error appears under `cannotReconcile`.

**3. Database** — **`pg-db-iot.yaml`**

```yaml file=kubernetes/postgres/pg-db-iot.yaml
```

```bash
kubectl apply -f "$DOCS/files/kubernetes/postgres/pg-db-iot.yaml"
kubectl -n postgres get database        # APPLIED: true
```

| Database | Owner | Credentials secret |
| --- | --- | --- |
| `platform` | `platform` | `pg-main-app` (created by CNPG) |
| `iot` | `iot` | `pg-iot-user` |

---

## 12. Loading data

Send a SQL file straight into the primary pod: no port-forward, no local Docker,
and the pod's `psql` 18 matches the server. `SET ROLE iot` makes the new objects
owned by `iot` instead of `postgres`.

```bash
PRIMARY=$(kubectl -n postgres get cluster pg-main -o jsonpath='{.status.currentPrimary}')

{ echo "SET ROLE iot;"; cat seed.sql; } | kubectl -n postgres exec -i "$PRIMARY" -c postgres -- \
  psql -d iot --single-transaction -v ON_ERROR_STOP=1

kubectl -n postgres exec "$PRIMARY" -c postgres -- psql -d iot -c '\dt'   # Owner: iot
```

If it fails, nothing is kept (single transaction). Lines with `OWNER TO <other role>`
or `CREATE EXTENSION` cannot run as `iot`; check first with
`grep -nE "OWNER TO|CREATE EXTENSION|GRANT|REVOKE" seed.sql`.

### Viewing and exporting data

```bash
kubectl -n postgres exec -it "$PRIMARY" -c postgres -- psql -d iot     # interactive (\dt, \d table, \x, \q)
kubectl -n postgres exec "$PRIMARY" -c postgres -- psql -d iot -c 'select * from devices limit 20;'

for t in assets devices sensors device_buses modbus_channels; do
  kubectl -n postgres exec "$PRIMARY" -c postgres -- psql -d iot -c \
    "\copy (select * from $t) to stdout with csv header" > "$t.csv"
done
```

---

## 13. Connecting applications and tools

### Applications inside the cluster (any namespace)

```
postgres://iot:<password>@pg-main-pooler-rw.postgres.svc:5432/iot?sslmode=require
```

Store it in a Secret in the application's namespace, not in the image:

```bash
kubectl -n <app-namespace> create secret generic iot-db \
  --from-literal=DATABASE_URL='postgres://iot:<password>@pg-main-pooler-rw.postgres.svc:5432/iot?sslmode=require'
```

Reference it in the Deployment with `envFrom: - secretRef: { name: iot-db }`.

Test from inside the cluster:

```bash
kubectl -n postgres run pgtest --rm -it --image=postgres:18-alpine --restart=Never -- \
  psql "postgres://iot:<password>@pg-main-pooler-rw.postgres.svc:5432/iot?sslmode=require" \
  -c 'select count(*) from devices;'
```

### From a workstation (development)

```bash
kubectl -n postgres port-forward svc/pg-main-rw 5432:5432       # leave running
```

```
DATABASE_URL=postgres://iot:<password>@localhost:5432/iot?sslmode=require
```

- `pg-main-rw` always points at the current primary (use it for admin and schema work).
- If port 5432 is taken locally, forward `15432:5432` and use `localhost:15432`.
- From inside a local Docker container, use `host.docker.internal` instead of `localhost`.
- URL-encode passwords that contain `@ : / # %`.

### VS Code

1. Install the **PostgreSQL** extension (`ms-ossdata.vscode-pgsql`).
2. Add a connection: host `localhost`, port `5432`, database `iot`, user `iot`,
   SSL mode `require` (with the port-forward running).
3. Set the extension's Copilot access mode to read-only for databases with real data.
4. Use `@pgsql` in Copilot Chat, or Agent mode for multi-step tasks.
5. Put project context for the AI in `.github/copilot-instructions.md`.

---

## 14. Health check

`pg-healthcheck.sh` checks Ceph, the Postgres cluster, backups, the pooler,
leftover volumes and Garage. It lives in this folder and runs every night on
`${ADMIN_HOST}` (which has both `kubectl` and the Garage container), from the crontab in
`../README.md`:

```
35 0 * * * cd $K/_storage/pg-pool && ./pg-healthcheck.sh >> $L/pg-healthcheck.log 2>&1
```

By hand: `cd k8s/_storage/pg-pool && ./pg-healthcheck.sh; echo "exit=$?"`.
Exit code: `0` all OK, `1` warnings, `2` failures.

| Check | Acts when |
| --- | --- |
| Ceph health and raw usage | not `HEALTH_OK`, or usage at 70% |
| Postgres status, instances, replication | fewer than 3 ready, no sync standby |
| Data and WAL volume usage | 80% full |
| WAL archiving, recovery window | archiving error, no base backup |
| Latest base backup | older than the threshold in the script — **lower it from 8 days to 2** now that backups are daily |
| Released PVs | leftovers holding Ceph space |
| Garage container and disk | stopped, or disk 80% full |

Things the script cannot check: run the restore test (section 10) every three
months. The second copy of the Garage data now exists off site (§18); its own result
is in `offsite-backup.log`.

---

## 15. Node maintenance: time sync and disk space

### Time sync (chrony)

Ceph monitors require clocks within 50ms of each other. `systemd-timesyncd`
let the nodes drift up to 240ms apart, so every node runs **chrony**:
`k8s-control-plane-1` syncs from the NTP.br pool and serves time to the subnet;
every other node follows it, with the internet pool as fallback.

**On k8s-control-plane-1:**

```bash
sudo apt install -y chrony
echo "pool br.pool.ntp.org iburst maxsources 4" | sudo tee /etc/chrony/sources.d/br-pool.sources
sudo tee /etc/chrony/conf.d/local-server.conf <<'EOF'
local stratum 10
allow ${NODE_SUBNET}
EOF
sudo systemctl restart chrony
```

`local stratum 10` keeps serving time if the internet servers become unreachable.

**On every other node** (control-plane-2/3, all workers, ${ADMIN_HOST}):

```bash
sudo apt install -y chrony
echo "pool br.pool.ntp.org iburst maxsources 4" | sudo tee /etc/chrony/sources.d/br-pool.sources
echo "server ${CP1_IP} iburst prefer" | sudo tee /etc/chrony/sources.d/cluster.sources
sudo systemctl restart chrony
```

**Verify:**

```bash
hostname; chronyc -n sources; chronyc tracking | grep -E "Reference ID|System time|Leap status"
kubectl -n rook-ceph exec -it deploy/rook-ceph-tools -- ceph time-sync-status
```

Expect `^*` on the selected source, `Leap status: Normal`, and every monitor
`HEALTH_OK` with a skew near 0.

### Disk space

Ceph monitors keep their data on each node's root disk (`/var/lib/rook`) and warn
below 30% free. Safe cleanup on every node:

```bash
sudo crictl rmi --prune                     # unused container images
sudo journalctl --vacuum-size=200M          # old system logs
sudo sed -i 's/^#\?SystemMaxUse=.*/SystemMaxUse=200M/' /etc/systemd/journald.conf
sudo systemctl restart systemd-journald     # cap the journal permanently
```

Never delete anything inside `/var/lib/rook`.

**Durable fix:** the nodes' 98GB disks give only 48GB to the root volume.
Check `sudo vgs`; if `VFree` shows space, extend online (no reboot):

```bash
sudo lvextend -r -l +100%FREE /dev/ubuntu-vg/ubuntu-lv
df -h /
```

---

## 16. Troubleshooting and lessons learned

| Symptom | Cause | Fix |
| --- | --- | --- |
| Postgres pod `Pending`, "Insufficient cpu/memory" | Worker requests fully reserved | Lowered Postgres resources; disabled the unused CephFS CSI driver |
| PVCs `Pending` | Normal with `WaitForFirstConsumer` until the pod schedules | Fix the pod scheduling |
| CephFS CSI pods reserving resources | Driver enabled but no CephFilesystem exists | `ROOK_CSI_ENABLE_CEPHFS: "false"` in `rook-ceph-operator-config`, then delete `drivers.csi.ceph.io/rook-ceph.cephfs.csi.ceph.com` |
| `helm upgrade` tries to take over resources | Chart version not pinned, so Helm pulled the latest | Always pass `--version` matching `helm list` |
| `clock skew detected on mon.X` | timesyncd drifting, NTP replies dropped | chrony on all nodes (section 15) |
| `mons are low on available space` | Root disks under 30% free | Image prune, journal cap, extend LVM |
| Database `APPLIED false`, "role does not exist" | Role not reconciled yet | Check `managedRolesStatus` |
| "username in secret does not match role" | Secret `username` differs from role name | Recreate the secret with the exact role name |
| `zsh: no matches found` | zsh expanding `[*]` | Quote the argument |
| `permission denied: ./script.sh` | File not executable | `chmod +x` or run with `bash` |
| WAL volume filling up | WAL archiving failing | Restore access to Garage quickly |
| Base backups listed by `kubectl get backups` disappeared | their `ScheduledBackup` was deleted (`backupOwnerReference: self`) | expected; the data is still in Garage and restorable (§8) |
| Health check warns "latest base backup older than …" right after switching to daily | threshold still set for weekly | lower it in `pg-healthcheck.sh` (§14) |
| Every pod fails DNS lookups (`server misbehaving` from 169.254.25.10) | CoreDNS down; the node DNS caches answer SERVFAIL | `kubectl -n kube-system get pods -l k8s-app=kube-dns`; see the NATS runbook §18 (Nov 5, 2026 incident) |

Additional notes:

- The Rook settings changed with `kubectl patch` are unknown to Helm. On the next
  `helm upgrade` of Rook, add `--set csi.enableCephfsDriver=false`.
- After changing the backup disk size, update the Garage layout capacity, the
  bucket quota and `retentionPolicy` together.
- Keep all YAML files from this README in Git, hosted off the backup host.
- Never commit secrets: passwords live in Kubernetes Secrets and the password manager.

---

## 17. File index

| File | Section | Purpose |
| --- | --- | --- |
| `pg-storage.yaml` | 3 | Ceph pool `pg-pool` and StorageClass `rook-ceph-block-pg` |
| `/etc/garage.toml` (${ADMIN_HOST}) | 5 | Garage configuration |
| `pg-objectstore.yaml` | 6 | Backup destination (Garage) and retention |
| `pg-cluster.yaml` | 7, 11 | Postgres cluster `pg-main` and managed roles |
| `pg-scheduled-backup.yaml` | 8 | Daily base backup `pg-main-daily` (23:00 UTC) |
| `pg-pooler.yaml` | 9 | PgBouncer pooler |
| `pg-restore-test.yaml` | 10 | Temporary restore test cluster |
| `pg-db-iot.yaml` | 11 | Database `iot` |
| `pg-healthcheck.sh` | 14 | Health check script (cron 00:35) |
| `pg-podmonitor.yaml` | 18 | Prometheus scraping for `pg-main` and the pooler |
| `../offsite/offsite-backup.sh` | 18 | Nightly off-site copy of Garage to SharePoint |
| `/etc/chrony/...` (all nodes) | 15 | Time sync configuration |

Secrets (created with `kubectl`, never stored in Git): `pg-backup-creds`,
`pg-iot-user`, `pg-main-app` (generated by CNPG), and each application's `iot-db`.

---

## 18. Off-site copy and monitoring

### Off-site copy

Garage and ${ADMIN_HOST} are a single machine: a lost disk would take every backup with it.
Each night at 00:00, `../offsite/offsite-backup.sh` copies `pg-backups` (and NATS's
backups) to SharePoint, encrypted by rclone with two passwords kept in the password
manager. It only copies — a broken or emptied Garage can't delete the off-site copy —
and keeps 30 days there. Setup, checks and restores: `../offsite/README.md`.

```bash
rclone ls spc:pg-backups | tail          # what's off site (names readable, contents encrypted)
grep -E 'OK|FAIL' k8s/_storage/logs/offsite-backup.log | tail
```

### Monitoring

Prometheus runs in the `monitoring` namespace (`../../_monitoring/README.md`) and
picks up PodMonitors from every namespace. `pg-podmonitor.yaml` scrapes the CNPG metrics
exporter of each instance and of the pooler. **Not applied yet** — check the labels it
selects on, then apply:

```bash
kubectl -n postgres get pods --show-labels | grep -oE 'cnpg.io/(cluster|podRole|poolerName)=[^,]*' | sort | uniq -c
#   expect cnpg.io/cluster=pg-main, cnpg.io/podRole=instance (3) and cnpg.io/poolerName=pg-main-pooler-rw (2)
kubectl apply -f "$DOCS/files/kubernetes/postgres/pg-podmonitor.yaml"
sleep 60
kubectl -n monitoring exec sts/prometheus-kps-prometheus -c prometheus -- \
  promtool query instant http://localhost:9090 'up{namespace="postgres"}'   # 5 × "=> 1"
```

If `cnpg.io/podRole` is missing on this CNPG version, remove that line from the first
PodMonitor. Useful queries: `cnpg_collector_up`, `cnpg_pg_replication_lag`,
`cnpg_pg_wal_archive_status`, `cnpg_backends_total`. In Grafana (Ops organization), import
the CloudNativePG dashboard (ID **20417**).

---

## 19. Another instance: cloud or a fresh cluster

| Piece | This cluster | Another cluster / cloud |
| --- | --- | --- |
| Storage (§3) | Ceph pool `pg-pool`, `rook-ceph-block-pg` | provider block storage (e.g. AWS `gp3`) in `storage.storageClass` / `walStorage.storageClass`; drop `pg-storage.yaml` |
| Operators (§4) | cert-manager, CNPG, Barman plugin | the same three, pinned versions |
| Backup target (§5–6) | Garage on ${ADMIN_HOST} | any S3: AWS S3, Cloudflare R2, Backblaze B2 — change `endpointURL` (drop it for AWS), `destinationPath` and the Secret; the rest is identical |
| Off-site copy (§18) | SharePoint via rclone | on a cloud S3 with versioning and object lock, use bucket replication to a second region instead |
| Cluster, pooler, roles, databases (§7–11) | as written | as written; size resources to the nodes |
| Monitoring (§18) | kube-prometheus-stack | same chart or the provider's managed Prometheus; keep `pg-podmonitor.yaml` |

Moving data from here to a new cluster: bootstrap it with `recovery` from this cluster's
object store (§10's restore cluster is exactly that), then point applications at it.
