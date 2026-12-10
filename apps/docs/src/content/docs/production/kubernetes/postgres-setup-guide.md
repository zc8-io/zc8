---
title: "PostgreSQL: first full setup guide"
description: "The earlier, longer PostgreSQL setup guide (kept for its explanations; the runbook is current)."
---

:::caution[Earlier guide]
Kept for its explanations. Its manifests are shown as they were then; the current ones are in the
[PostgreSQL runbook](/docs/production/kubernetes/postgres/) and served at `$DOCS/files/kubernetes/postgres/`.
:::

Step-by-step record of how the production PostgreSQL service was built on the
reference Kubernetes cluster: CloudNativePG on Rook-Ceph block storage, with
continuous backups to a Garage S3 server outside the cluster. The steps are in
the order to follow for a rebuild, and every value is the one in use.

**Final state reached (all checks passing):**

- [x] Ceph `HEALTH_OK`, clocks synchronized, monitor disks with headroom
- [x] PostgreSQL 18 cluster `pg-main`: 3 instances, one per worker, synchronous replication
- [x] Continuous WAL archiving + weekly base backups to Garage on `${ADMIN_HOST}`
- [x] PgBouncer pooler for applications
- [x] Failover tested, point-in-time restore tested
- [x] Database `iot` created declaratively and seeded (73 devices)
- [x] Applications connect through the pooler from any namespace
- [x] `pg-healthcheck.sh` reports all checks passed

## Contents

- [Architecture](#architecture)
- [Step 0 — Prerequisites and cluster health](#step-0--prerequisites-and-cluster-health)
- [Step 1 — Free node resources](#step-1--free-node-resources)
- [Step 2 — Time synchronization (chrony)](#step-2--time-synchronization-chrony)
- [Step 3 — Node disk space](#step-3--node-disk-space)
- [Step 4 — Ceph pool and StorageClass for Postgres](#step-4--ceph-pool-and-storageclass-for-postgres)
- [Step 5 — Install the operators](#step-5--install-the-operators)
- [Step 6 — Garage backup server on ${ADMIN_HOST}](#step-6--garage-backup-server-on-admin_host)
- [Step 7 — Connect the cluster to Garage](#step-7--connect-the-cluster-to-garage)
- [Step 8 — Create the Postgres cluster](#step-8--create-the-postgres-cluster)
- [Step 9 — Scheduled backups](#step-9--scheduled-backups)
- [Step 10 — Connection pooler](#step-10--connection-pooler)
- [Step 11 — Failover test](#step-11--failover-test)
- [Step 12 — Restore test](#step-12--restore-test)
- [Step 13 — Health check](#step-13--health-check)
- [Step 14 — Create users and databases](#step-14--create-users-and-databases)
- [Step 15 — Load data](#step-15--load-data)
- [Step 16 — Connect applications and tools](#step-16--connect-applications-and-tools)
- [Operations routine](#operations-routine)
- [Troubleshooting](#troubleshooting)
- [Open items](#open-items)
- [File index](#file-index)
- [Appendix A — pg-healthcheck.sh](#appendix-a--pg-healthchecksh)
- [Appendix B — Daily health check with systemd](#appendix-b--daily-health-check-with-systemd)

---

## Architecture

| Component | Runs on | Purpose |
| --- | --- | --- |
| Rook-Ceph 1.19 (Helm releases `rook-ceph`, `rook-ceph-cluster`) | Kubernetes, `rook-ceph` | Block storage (RBD) for all stateful apps |
| CloudNativePG 1.30 | Kubernetes, `cnpg-system` | Manages Postgres: replication, failover, backups |
| Barman Cloud plugin 0.15 | Kubernetes, `cnpg-system` | Ships WAL and base backups to S3 |
| Postgres cluster `pg-main` (PostgreSQL 18) | Kubernetes, `postgres` | Primary + 2 synchronous replicas |
| Pooler `pg-main-pooler-rw` (PgBouncer) | Kubernetes, `postgres` | Connection pooling for applications |
| Ceph pool `pg-pool` (2 replicas) | Rook-Ceph | Postgres volumes |
| Garage | `${ADMIN_HOST}` (Linux admin/backup host, outside the cluster) | S3-compatible backup target |

### Node inventory (subnet `${NODE_SUBNET}`, Ubuntu 22.04, Kubernetes 1.35)

| Node | IP | Role |
| --- | --- | --- |
| k8s-control-plane-1 | ${CP1_IP} | Control plane; **time source for the cluster** |
| k8s-control-plane-2 | ${CP2_IP} | Control plane |
| k8s-control-plane-3 | ${CP3_IP} | Control plane |
| k8s-worker-1 | ${WORKER1_IP} | Worker; Ceph OSD, mon.b, mgr.b |
| k8s-worker-2 | ${WORKER2_IP} | Worker; Ceph OSD, mon.c, mgr.a |
| k8s-worker-3 | ${WORKER3_IP} | Worker; Ceph OSD, mon.a |
| k8s-worker-4 | ${WORKER4_IP} | Worker; operators, apps |
| ${ADMIN_HOST} | outside the cluster | `kubectl`/`helm` admin host and Garage backup server |

### Capacity decisions

- Ceph raw capacity: 3 workers × 40GB = 120GB.
- Postgres instance: 5Gi data + 2Gi WAL. Three instances on a 2-replica pool use
  at most 42GB of raw Ceph. RBD is thin-provisioned, so real use is only what
  Postgres writes (128MB at setup).
- Postgres already keeps 3 copies of the data, so its Ceph pool keeps 2, not 3.
- Backups: weekly base backup + continuous WAL, 7-day retention.

---

## Step 0 — Prerequisites and cluster health

Admin tools on `${ADMIN_HOST}`: `kubectl` (cluster admin), `helm`, `krew`, `jq`, Docker.

```bash
kubectl get nodes -o wide
kubectl -n rook-ceph exec -it deploy/rook-ceph-tools -- ceph status    # want HEALTH_OK
kubectl -n rook-ceph exec -it deploy/rook-ceph-tools -- ceph df
uname -r    # on each worker: 5.15 here, so the full RBD feature set is supported
```

> **zsh:** quote any argument that contains `[*]` (for example
> `-o 'custom-columns=...'`); otherwise zsh fails with `no matches found`.

---

## Step 1 — Free node resources

**Why:** the first Postgres pod stayed `Pending` with
`4 Insufficient cpu, 4 Insufficient memory`. The workers were 82–98% reserved
(requests), although actual use was only 6–13% CPU.

### 1.1 Inspect reservations and real usage

```bash
kubectl describe nodes | grep -E "^Name:|^  cpu |^  memory "

kubectl get pods -A -o 'custom-columns=NODE:.spec.nodeName,NS:.metadata.namespace,POD:.metadata.name,CPU:.spec.containers[*].resources.requests.cpu,MEM:.spec.containers[*].resources.requests.memory' \
  | grep worker | sort

kubectl top nodes
```

### 1.2 Disable the unused CephFS CSI driver

The CephFS CSI pods reserved about 950m CPU and 1.6Gi per Ceph worker, but no
CephFilesystem existed and every PVC uses RBD.

Confirm CephFS is unused:

```bash
kubectl -n rook-ceph get cephfilesystem          # No resources found
kubectl get storageclass                         # only rbd.csi.ceph.com provisioners
kubectl get pvc -A -o 'custom-columns=NS:.metadata.namespace,NAME:.metadata.name,SC:.spec.storageClassName'
```

Disable it in the operator config and remove the driver resource:

```bash
kubectl -n rook-ceph patch configmap rook-ceph-operator-config \
  --type merge -p '{"data":{"ROOK_CSI_ENABLE_CEPHFS":"false"}}'
kubectl -n rook-ceph rollout restart deploy/rook-ceph-operator

# Rook 1.19 stops creating the driver but does not delete an existing one:
kubectl -n rook-ceph delete drivers.csi.ceph.io rook-ceph.cephfs.csi.ceph.com
```

> Delete only the **cephfs** driver. `rook-ceph.rbd.csi.ceph.com` serves every volume.

Verify:

```bash
kubectl -n rook-ceph get drivers.csi.ceph.io     # only rook-ceph.rbd.csi.ceph.com
kubectl -n rook-ceph get pods | grep csi         # only rbd plugins + ceph-csi-controller-manager
```

> **Helm note:** this change is not in the Helm values. On any future
> `helm upgrade` of `rook-ceph`, pin the installed version and keep the setting:
> `helm upgrade rook-ceph rook-release/rook-ceph -n rook-ceph --version v1.19.0 --reuse-values --set csi.enableCephfsDriver=false`.
> Never run `helm upgrade` without `--version`: it tries to jump to the latest chart.

Result: free capacity per worker went from about 150–600Mi to 1.1–2Gi, enough
for one Postgres instance on each of three workers.

---

## Step 2 — Time synchronization (chrony)

**Why:** Ceph reported `clock skew detected on mon.a, mon.c` (up to 154ms; the
limit is 50ms). `systemd-timesyncd` showed `System clock synchronized: no` on
every node: it had lost NTP replies and the clocks drifted freely. Ceph monitors
can lose quorum when skew grows, which stops all storage I/O.

**Design:** every node runs chrony. `k8s-control-plane-1` syncs from the NTP.br
pool and serves time to the subnet; every other node prefers it, with the
internet pool as fallback.

### 2.1 Time source: k8s-control-plane-1

```bash
sudo apt install -y chrony
echo "pool br.pool.ntp.org iburst maxsources 4" | sudo tee /etc/chrony/sources.d/br-pool.sources
sudo tee /etc/chrony/conf.d/local-server.conf <<'EOF'
local stratum 10
allow ${NODE_SUBNET}
EOF
sudo systemctl restart chrony
sudo ufw status      # if active: sudo ufw allow from ${NODE_SUBNET} to any port 123 proto udp
```

`local stratum 10` keeps serving time to the cluster if internet NTP becomes
unreachable again. Do **not** add `cluster.sources` on this node (it would list
itself as a source).

Verify:

```bash
sudo ss -ulpn | grep ':123'                     # chronyd listening
chronyc -n sources                              # internet servers, one marked ^*
chronyc tracking | grep -E "Reference ID|Stratum|Leap status"   # Stratum 2-3, Normal
```

### 2.2 All other nodes

Run on k8s-control-plane-2, k8s-control-plane-3, all four workers, and ${ADMIN_HOST}:

```bash
sudo apt install -y chrony
echo "pool br.pool.ntp.org iburst maxsources 4" | sudo tee /etc/chrony/sources.d/br-pool.sources
echo "server ${CP1_IP} iburst prefer" | sudo tee /etc/chrony/sources.d/cluster.sources
sudo systemctl restart chrony
sleep 20
hostname; chronyc -n sources; chronyc tracking | grep -E "Reference ID|System time|Leap status"
```

Expected: `^* ${CP1_IP}`, `Leap status: Normal`, offset in microseconds.

### 2.3 Verify in Ceph (wait about 5 minutes)

```bash
kubectl -n rook-ceph exec -it deploy/rook-ceph-tools -- ceph time-sync-status
```

All three monitors: `"skew": 0`, `"health": "HEALTH_OK"`.

> **Diagnosing NTP blocks:** `sudo tcpdump -ni any udp port 123 -c 30` while
> restarting chrony. Outgoing requests with no replies means UDP 123 is blocked
> on the network. During setup it was blocked for a while; an outbound access
> request was sent to IT (time sync, container registries, Ubuntu mirrors, Helm
> repositories, GitHub). NTP has since worked from all nodes.

---

## Step 3 — Node disk space

**Why:** Ceph reported `mons a,b are low on available space` (27–28% free; the
warning starts below 30%). Monitors keep their database on the node's root disk
under `/var/lib/rook` and shut down at 5% free.

### 3.1 Inspect

```bash
df -h /
sudo du -xh --max-depth=1 / 2>/dev/null | sort -h | tail -8
sudo du -sh /var/lib/containerd /var/log /var/lib/rook
sudo journalctl --disk-usage
```

Main consumers per node: container images 15–17GB, logs 4–6GB.

### 3.2 Clean up (run on every node)

```bash
sudo crictl rmi --prune                      # unused container images
sudo journalctl --vacuum-size=200M           # old system logs
sudo sed -i 's/^#\?SystemMaxUse=.*/SystemMaxUse=200M/' /etc/systemd/journald.conf
sudo systemctl restart systemd-journald      # cap the journal permanently
df -h /
```

> Never delete anything inside `/var/lib/rook`.

Result on worker-2: 3.7GB of journal and 32 old images removed, 66% → 43% used.
Ceph returned to `HEALTH_OK`.

### 3.3 Durable fix (recommended, see [Open items](#open-items))

Each node has a 98GB disk, but the Ubuntu installer gave the root volume only 48GB:

```bash
sudo vgs                                      # VFree 49,00g
sudo lvextend -r -l +100%FREE /dev/ubuntu-vg/ubuntu-lv    # online, no reboot
df -h /                                       # ~96GB
```

---

## Step 4 — Ceph pool and StorageClass for Postgres

**`pg-storage.yaml`**

```yaml file=kubernetes/postgres/pg-storage.yaml
```

| Setting | Reason |
| --- | --- |
| `size: 2` | Postgres replicates itself; 3 Ceph copies would store each byte 9 times |
| `reclaimPolicy: Retain` | Deleting a PVC or the cluster by mistake does not destroy the data |
| `ext4` | `xfs` can deadlock when pods run on the same nodes as the OSDs |
| `WaitForFirstConsumer` | Volume is created only after its pod is scheduled (a `Pending` PVC with an unscheduled pod is normal) |

```bash
kubectl apply -f pg-storage.yaml
kubectl -n rook-ceph get cephblockpool pg-pool        # PHASE: Ready
```

### 4.1 Test the StorageClass

**`pg-test.yaml`**

```yaml
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: pg-test
  namespace: default
spec:
  accessModes: [ReadWriteOnce]
  storageClassName: rook-ceph-block-pg
  resources:
    requests:
      storage: 1Gi
---
apiVersion: v1
kind: Pod
metadata:
  name: pg-test
  namespace: default
spec:
  containers:
  - name: t
    image: busybox
    command: ["sh", "-c", "echo ok > /data/f && cat /data/f && sleep 3600"]
    volumeMounts: [{ name: d, mountPath: /data }]
  volumes:
  - name: d
    persistentVolumeClaim: { claimName: pg-test }
```

```bash
kubectl apply -f pg-test.yaml
kubectl logs pg-test                   # prints: ok
kubectl delete -f pg-test.yaml
```

### 4.2 Removing a retained volume (use whenever a Postgres volume is intentionally removed)

```bash
kubectl get pv | grep Released
PV=<pv-name>
IMG=$(kubectl get pv $PV -o jsonpath='{.spec.csi.volumeAttributes.imageName}')
echo $IMG                              # must print csi-vol-...; stop if empty
kubectl delete pv $PV
kubectl -n rook-ceph exec -it deploy/rook-ceph-tools -- rbd rm pg-pool/$IMG
```

---

## Step 5 — Install the operators

### 5.1 cert-manager (required by the Barman Cloud plugin)

```bash
helm repo add jetstack https://charts.jetstack.io
helm upgrade --install cert-manager jetstack/cert-manager \
  --namespace cert-manager --create-namespace --set crds.enabled=true
kubectl -n cert-manager get pods
```

### 5.2 CloudNativePG

```bash
helm repo add cnpg https://cloudnative-pg.github.io/charts
helm repo update
helm upgrade --install cnpg cnpg/cloudnative-pg \
  --namespace cnpg-system --create-namespace
kubectl krew install cnpg              # the "kubectl cnpg" plugin
kubectl -n cnpg-system get pods
```

### 5.3 Barman Cloud plugin

Get the manifest of the latest release from the `cloudnative-pg/plugin-barman-cloud`
GitHub releases page:

```bash
kubectl apply -f https://github.com/cloudnative-pg/plugin-barman-cloud/releases/download/<VERSION>/manifest.yaml
kubectl -n cnpg-system get pods        # cnpg and barman-cloud Running
```

---

## Step 6 — Garage backup server on ${ADMIN_HOST}

**Why Garage:** CNPG backs up only to S3-compatible storage. MinIO's community
edition no longer ships binaries or images; Garage is small, maintained and
suited to a single host.

> Garage must stay online. If WAL cannot be archived it accumulates on the 2Gi
> WAL volumes, and Postgres stops accepting writes when they fill.

All commands run on `${ADMIN_HOST}`.

### 6.1 Storage and config

```bash
sudo mkdir -p /srv/garage/meta /srv/garage/data
```

**`/etc/garage.toml`**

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

```bash
sudo chmod 600 /etc/garage.toml
```

`s3_region = "us-east-1"` matches the backup client's default and avoids signature errors.

### 6.2 Run Garage

Host networking is used so `ufw` rules apply (Docker's `-p` bypasses `ufw`):

```bash
docker run -d --name garage --restart unless-stopped \
  --network host \
  -v /etc/garage.toml:/etc/garage.toml:ro \
  -v /srv/garage/meta:/var/lib/garage/meta \
  -v /srv/garage/data:/var/lib/garage/data \
  dxflrs/garage:<version>
```

### 6.3 Node, bucket and key

```bash
alias garage="docker exec -ti garage /garage"
garage status                                        # copy the node ID
garage layout assign -z home -c 5G <node-id>
garage layout apply --version 1
garage bucket create pg-backups
garage bucket set-quotas pg-backups --max-size 2GiB  # keep below the disk's free space
garage key create pg-backup-key                      # note the Key ID and Secret key
garage bucket allow --read --write --owner pg-backups --key pg-backup-key
garage bucket info pg-backups
```

### 6.4 Firewall

```bash
for ip in ${WORKER1_IP} ${WORKER2_IP} ${WORKER3_IP} ${WORKER4_IP}; do
  sudo ufw allow from $ip to any port 3900 proto tcp
done
```

### 6.5 Let the admin user run Docker (needed by the health check)

```bash
sudo usermod -aG docker $USER      # then log out and back in
```

---

## Step 7 — Connect the cluster to Garage

```bash
kubectl create namespace postgres

kubectl run nettest --rm -it --image=busybox --restart=Never -- \
  wget -S -O- http://<${ADMIN_HOST}-ip>:3900       # any HTTP reply (even 403) = reachable

kubectl -n postgres create secret generic pg-backup-creds \
  --from-literal=ACCESS_KEY_ID=<garage-key-id> \
  --from-literal=ACCESS_SECRET_KEY=<garage-secret-key>
```

**`pg-objectstore.yaml`** — use the IP, not a hostname, so the client uses
path-style bucket URLs:

```yaml
apiVersion: barmancloud.cnpg.io/v1
kind: ObjectStore
metadata:
  name: pg-backup-store
  namespace: postgres
spec:
  configuration:
    destinationPath: s3://pg-backups/pg-main
    endpointURL: http://<${ADMIN_HOST}-ip>:3900
    s3Credentials:
      accessKeyId:
        name: pg-backup-creds
        key: ACCESS_KEY_ID
      secretAccessKey:
        name: pg-backup-creds
        key: ACCESS_SECRET_KEY
    wal:
      compression: gzip
    data:
      compression: gzip
  retentionPolicy: "7d"
```

```bash
kubectl apply -f pg-objectstore.yaml
```

---

## Step 8 — Create the Postgres cluster

**`pg-cluster.yaml`**

```yaml file=kubernetes/postgres/pg-cluster.yaml
```

| Setting | Reason |
| --- | --- |
| `podAntiAffinityType: required` | Each instance on a different worker |
| `synchronous: any / 1` | Every commit exists on 2 nodes before it is confirmed |
| `250m / 768Mi` | Fits the free capacity after Step 1 (the first attempt with 1 CPU / 4Gi could not be scheduled) |
| no CPU limit | Postgres can burst on idle CPU without throttling (QoS shows `Burstable`) |
| `max_connections: 100` | Apps connect through PgBouncer, so few server connections are needed |
| `managed.roles` | Added in [Step 14](#step-14--create-users-and-databases); leave it out on a first install until its secret exists |

```bash
kubectl apply -f pg-cluster.yaml
kubectl -n postgres get pods -w
kubectl cnpg status pg-main -n postgres
```

**Healthy:** `Cluster in healthy state`, 3/3 ready, two standbys `streaming`
with sync state `quorum`, `Working WAL archiving: OK`.

If a pod stays `Pending`, `kubectl -n postgres describe pod <pod>` shows why. A
pending `initdb` job keeps its original resources, so after changing them:
`kubectl -n postgres delete cluster pg-main`, wait for the PVCs to disappear,
then apply again.

---

## Step 9 — Scheduled backups

**`pg-scheduled-backup.yaml`**

```yaml
apiVersion: postgresql.cnpg.io/v1
kind: ScheduledBackup
metadata:
  name: pg-main-weekly
  namespace: postgres
spec:
  schedule: "0 0 3 * * 0"     # Sundays 03:00 (6 fields, seconds first)
  backupOwnerReference: self
  cluster:
    name: pg-main
  method: plugin
  pluginConfiguration:
    name: barman-cloud.cloudnative-pg.io
  immediate: true             # also take the first backup now
```

```bash
kubectl apply -f pg-scheduled-backup.yaml
kubectl -n postgres get backups -w         # reaches: completed
kubectl cnpg status pg-main -n postgres    # recovery window now shown
```

---

## Step 10 — Connection pooler

**`pg-pooler.yaml`**

```yaml file=kubernetes/postgres/pg-pooler.yaml
```

```bash
kubectl apply -f pg-pooler.yaml
kubectl -n postgres get pods -l cnpg.io/poolerName=pg-main-pooler-rw
```

**Multitenancy rule:** in transaction pooling, set the tenant for row-level
security with `SET LOCAL app.tenant_id = '...'` inside each transaction. A plain
`SET` stays on the pooled server connection and can leak to another client.

---

## Step 11 — Failover test

```bash
kubectl cnpg status pg-main -n postgres         # note the primary
kubectl -n postgres delete pod <primary-pod>
kubectl cnpg status pg-main -n postgres         # a standby is promoted within seconds
```

Result: `pg-main-2` became primary; the deleted pod rejoined as a standby.

---

## Step 12 — Restore test

Write a marker row after the base backup and force a WAL switch, so the test
proves WAL replay (point-in-time recovery), not only the base backup:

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
kubectl apply -f pg-restore-test.yaml
kubectl cnpg status pg-restore-test -n postgres       # wait for healthy
kubectl cnpg psql pg-restore-test -n postgres -- -d platform -c 'SELECT * FROM restore_check;'
```

The restored cluster shows a new timeline and `Continuous Backup not configured`;
both are correct for a throwaway restore. It must not archive into `pg-main`'s path.
In a real disaster recovery that replaces `pg-main`, give the new cluster its own
`destinationPath` (for example `s3://pg-backups/pg-main-v2`).

Clean up:

```bash
kubectl cnpg psql pg-main -n postgres -- -d platform -c 'DROP TABLE restore_check;'
kubectl delete -f pg-restore-test.yaml
# then remove its Released PV and Ceph image (Step 4.2)
kubectl -n rook-ceph exec -it deploy/rook-ceph-tools -- rbd ls pg-pool   # exactly 6 images
```

---

## Step 13 — Health check

`pg-healthcheck.sh` ([Appendix A](#appendix-a--pg-healthchecksh)) checks Ceph,
Postgres, replication, volume usage, backups, the pooler, leftover volumes and
Garage. Run it on `${ADMIN_HOST}`:

```bash
sudo apt install -y jq
chmod +x pg-healthcheck.sh
./pg-healthcheck.sh
```

Final result of this setup:

```
== Ceph
  OK    ceph: HEALTH_OK
  OK    Ceph raw usage 6%
== Postgres cluster pg-main
  OK    status: Cluster in healthy state
  OK    ready instances: 3/3
  OK    primary pg-main-2 accepts writes
  OK    streaming replicas: 2
  OK    synchronous standbys: 2
  OK    /var/lib/postgresql/data 1% used
  OK    /var/lib/postgresql/wal 12% used
== Backups
  OK    WAL archiving to Garage working
  OK    WALs waiting to be archived: 0
  OK    recovery window present
  OK    latest base backup completed 5d ago
== Pooler
  OK    pooler ready replicas: 2
== Storage
  OK    no leftover Released PVs
== Garage (backup host)
  OK    garage container running
  OK    /srv/garage disk 75% used
RESULT: all checks passed
```

Exit codes: `0` all OK, `1` warnings, `2` failures. To run it daily, see
[Appendix B](#appendix-b--daily-health-check-with-systemd).

---

## Step 14 — Create users and databases

Users and databases are declared in YAML, so a rebuilt cluster recreates them.
Example: user and database `iot`.

### 14.1 Password secret

The secret's `username` must equal the role name exactly.

```bash
NEWPASS=$(openssl rand -base64 24 | tr -d '/+=')     # letters and digits only
kubectl -n postgres create secret generic pg-iot-user \
  --type=kubernetes.io/basic-auth \
  --from-literal=username=iot \
  --from-literal=password="$NEWPASS" \
  --dry-run=client -o yaml | kubectl apply -f -
kubectl -n postgres label secret pg-iot-user cnpg.io/reload=true --overwrite
echo "$NEWPASS"      # store in a password manager
```

The `cnpg.io/reload` label makes CNPG apply password changes from the secret
automatically. Run the same commands to rotate the password.

### 14.2 Role

Add the `managed.roles` entry to `pg-cluster.yaml` (shown in Step 8), then:

```bash
kubectl apply -f pg-cluster.yaml
kubectl -n postgres get cluster pg-main -o jsonpath='{.status.managedRolesStatus}{"\n"}'
```

`iot` must be listed under `reconciled`; problems appear under `cannotReconcile`.

### 14.3 Database

**`pg-db-iot.yaml`**

```yaml file=kubernetes/postgres/pg-db-iot.yaml
```

```bash
kubectl apply -f pg-db-iot.yaml
kubectl -n postgres get database        # pg-main-iot  APPLIED: true
kubectl cnpg psql pg-main -n postgres -- -c '\du'
```

### Databases in use

| Database | Owner | Credentials secret |
| --- | --- | --- |
| `platform` | `platform` | `pg-main-app` (generated by CNPG) |
| `iot` | `iot` | `pg-iot-user` |

To add another database, repeat 14.1–14.3 with the new name.

---

## Step 15 — Load data

The registry seed (the earlier API's `scripts/seed.sql`: assets, devices,
sensors, device_buses, modbus_channels) was loaded straight into the primary pod.
No port-forward or local Docker is needed, and the pod's `psql` 18 matches the
server. `SET ROLE iot` makes `iot` the owner of every created object.

```bash
cd api/scripts   # the earlier API repository
grep -nE "OWNER TO|CREATE EXTENSION|GRANT|REVOKE" seed.sql    # should print nothing

PRIMARY=$(kubectl -n postgres get cluster pg-main -o jsonpath='{.status.currentPrimary}')

{ echo "SET ROLE iot;"; cat seed.sql; } | kubectl -n postgres exec -i "$PRIMARY" -c postgres -- \
  psql -d iot --single-transaction -v ON_ERROR_STOP=1
```

Verify:

```bash
kubectl -n postgres exec "$PRIMARY" -c postgres -- psql -d iot -c '\dt'      # Owner: iot
kubectl -n postgres exec "$PRIMARY" -c postgres -- psql -d iot -c \
  "select 'assets', count(*) from assets union all select 'devices', count(*) from devices union all select 'sensors', count(*) from sensors union all select 'device_buses', count(*) from device_buses union all select 'modbus_channels', count(*) from modbus_channels;"
```

`--single-transaction` with `ON_ERROR_STOP` means a failure leaves the database
unchanged.

### Viewing and exporting data

```bash
kubectl -n postgres exec -it "$PRIMARY" -c postgres -- psql -d iot     # \dt, \d table, \x, \q
kubectl -n postgres exec "$PRIMARY" -c postgres -- psql -d iot -c 'select * from devices limit 20;'

for t in assets devices sensors device_buses modbus_channels; do
  kubectl -n postgres exec "$PRIMARY" -c postgres -- psql -d iot -c \
    "\copy (select * from $t) to stdout with csv header" > "$t.csv"
done
```

---

## Step 16 — Connect applications and tools

### Applications in the cluster (any namespace)

```bash
DATABASE_URL=postgres://iot:<password>@pg-main-pooler-rw.postgres.svc:5432/iot?sslmode=require
```

Keep it in a Secret in the application's namespace, not in the image or a committed `.env`:

```bash
kubectl -n <app-namespace> create secret generic iot-db \
  --from-literal=DATABASE_URL='postgres://iot:<password>@pg-main-pooler-rw.postgres.svc:5432/iot?sslmode=require'
```

```yaml
# in the Deployment's container spec
envFrom:
- secretRef:
    name: iot-db
```

Test from inside the cluster (returned 73 devices):

```bash
kubectl -n postgres run pgtest --rm -it --image=postgres:18-alpine --restart=Never -- \
  psql "postgres://iot:<password>@pg-main-pooler-rw.postgres.svc:5432/iot?sslmode=require" \
  -c 'select count(*) from devices;'
```

### Workstation (development)

```bash
kubectl -n postgres port-forward svc/pg-main-rw 5432:5432      # leave running
```

```bash
DATABASE_URL=postgres://iot:<password>@localhost:5432/iot?sslmode=require
```

| Situation | Use |
| --- | --- |
| Admin and schema work | `svc/pg-main-rw` (always the current primary) |
| Port 5432 already used locally | forward `15432:5432`, connect to `localhost:15432` |
| Client running inside local Docker | `host.docker.internal` instead of `localhost` |
| Password with `@ : / # %` | URL-encode it |

Read a password from the cluster without typing it:

```bash
kubectl -n postgres get secret pg-iot-user -o jsonpath='{.data.password}' | base64 -d; echo
```

### VS Code

1. Install the **PostgreSQL** extension (`ms-ossdata.vscode-pgsql`).
2. Start the port-forward and add a connection: host `localhost`, port `5432`,
   database `iot`, user `iot`, SSL mode `require`.
3. Set the extension's Copilot access mode to read-only for databases with real data.
4. Use `@pgsql` in Copilot Chat, or Agent mode for multi-step tasks.
5. Put project context for the AI in `.github/copilot-instructions.md`
   (database, domain, tenant rules, migration rules).

---

## Operations routine

| When | Task |
| --- | --- |
| Daily | `./pg-healthcheck.sh` (or the systemd timer in Appendix B) |
| Weekly | Base backup runs automatically (Sunday 03:00); check `kubectl -n postgres get backups` |
| Every 3 months | Restore test (Step 12) |
| On demand | Grow a volume: raise `size`/`walStorage.size` in `pg-cluster.yaml` and apply |
| On demand | Postgres minor upgrade: change the image tag and apply (rolling, replicas first) |
| Before Rook upgrades | Pin `--version`, keep `csi.enableCephfsDriver=false`, follow Rook's upgrade guide one minor at a time |

---

## Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| Postgres pod `Pending`: "Insufficient cpu/memory" | Worker requests fully reserved | Step 1; smaller Postgres resources |
| PVC `Pending` | Normal with `WaitForFirstConsumer` until the pod is scheduled | Fix pod scheduling |
| `helm upgrade` fails on resource ownership | Chart version not pinned, Helm tried the latest chart | Always pass `--version` from `helm list` |
| `helm upgrade` times out | `charts.rook.io` unreachable | Retry, or patch `rook-ceph-operator-config` directly |
| CephFS CSI pods remain after disabling | Rook 1.19 does not delete an existing driver | Delete `drivers.csi.ceph.io/rook-ceph.cephfs.csi.ceph.com` |
| `clock skew detected on mon.X` | Clocks not disciplined | Step 2 |
| chrony `Reach 0` on every source | UDP 123 blocked on the network | `tcpdump` to confirm; local time source on control-plane-1 |
| `mons are low on available space` | Root disk under 30% free | Step 3 |
| `cnpg status`: "unable to handle the request (pods/proxy)" | Instance still starting | Wait a minute and retry |
| Database `APPLIED false`: "role does not exist" | Role not reconciled | Check `managedRolesStatus` |
| "username in secret does not match role" | Secret `username` differs from the role name | Recreate the secret (14.1) |
| WAL archiving errors | Garage unreachable or credentials wrong | Reachability test (Step 7), `ufw` on ${ADMIN_HOST}, `endpointURL` uses the IP |
| WAL volume filling up | Archiving failing | Restore access to Garage quickly; Postgres stops writing when WAL is full |
| `zsh: no matches found` | zsh expanding `[*]` | Quote the argument |
| `permission denied: ./script.sh` | Not executable | `chmod +x` or `bash ./script.sh` |
| Health check: "garage container not found" on ${ADMIN_HOST} | User not in the `docker` group | Step 6.5 |

---

## Open items

| Item | Why | Action |
| --- | --- | --- |
| Extend root volumes on all nodes | Only 48GB of 98GB used; images and logs grow back | Step 3.3 |
| Dedicated disk for `/srv/garage` | ${ADMIN_HOST}'s disk is 75% used | Add a disk, then raise Garage capacity, bucket quota and `retentionPolicy` to `30d` |
| Second copy of backups | Garage keeps a single copy on one disk | Periodic `rclone`/`rsync` of `/srv/garage` to another machine |
| Strong password for `iot` | The initial password equalled the username | Step 14.1 rotation, then update app secrets |
| Control-plane memory | Real usage 87–95% on control-plane nodes | Investigate or add RAM; etcd is at risk under memory pressure |
| Manifests in Git | Cluster must be rebuildable from files | Commit all YAML and this README; never commit secrets |

---

## File index

| File | Step | Purpose |
| --- | --- | --- |
| `pg-storage.yaml` | 4 | Ceph pool `pg-pool`, StorageClass `rook-ceph-block-pg` |
| `pg-test.yaml` | 4.1 | StorageClass test |
| `/etc/garage.toml` (${ADMIN_HOST}) | 6 | Garage configuration |
| `pg-objectstore.yaml` | 7 | Backup destination and retention |
| `pg-cluster.yaml` | 8, 14 | Postgres cluster and managed roles |
| `pg-scheduled-backup.yaml` | 9 | Weekly base backup |
| `pg-pooler.yaml` | 10 | PgBouncer pooler |
| `pg-restore-test.yaml` | 12 | Temporary restore cluster |
| `pg-db-iot.yaml` | 14 | Database `iot` |
| `pg-healthcheck.sh` | 13 | Health check (Appendix A) |
| `/etc/chrony/sources.d/*.sources`, `/etc/chrony/conf.d/local-server.conf` | 2 | Time sync |

Secrets (created with `kubectl`, never committed): `pg-backup-creds`,
`pg-iot-user`, `pg-main-app` (CNPG-generated), and each application's `iot-db`.

---

## Appendix A — pg-healthcheck.sh

```bash file=kubernetes/postgres/pg-healthcheck.sh
```

## Appendix B — Daily health check with systemd

Run on `${ADMIN_HOST}`, as the user whose `~/.kube/config` reaches the cluster.
Replace `youruser` and the script path.

**`/etc/systemd/system/pg-healthcheck.service`**

```ini
[Unit]
Description=PostgreSQL and Ceph health check

[Service]
Type=oneshot
User=youruser
ExecStart=/home/youruser/bin/pg-healthcheck.sh
```

**`/etc/systemd/system/pg-healthcheck.timer`**

```ini
[Unit]
Description=Daily PostgreSQL and Ceph health check

[Timer]
OnCalendar=*-*-* 07:00:00
Persistent=true

[Install]
WantedBy=timers.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now pg-healthcheck.timer
sudo systemctl start pg-healthcheck.service      # run once now
journalctl -u pg-healthcheck.service -n 40       # read the result
```

A non-zero exit marks the service as failed in `systemctl --failed`, which any
monitoring that watches systemd units can alert on.
