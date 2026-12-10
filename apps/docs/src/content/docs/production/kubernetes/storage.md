---
title: Storage (Rook-Ceph)
description: Replicated block storage with one pool, quota and StorageClass per workload.
---

zc8's stateful parts (PostgreSQL, NATS JetStream, Prometheus) use Ceph RBD block volumes through Rook.

## Rook-Ceph

Install the Rook operator and a `CephCluster` following Rook's guide (tested with **Rook v1.19.0**).
Use raw disks on at least three workers; Ceph keeps copies on different hosts. Install the toolbox
(`rook-ceph-tools`) for `ceph` commands.

If you don't use CephFS, disable its driver so it doesn't run on every node:

```bash
helm upgrade rook-ceph rook-release/rook-ceph -n rook-ceph --version v1.19.0 --reuse-values \
  --set csi.enableCephfsDriver=false
```

## One pool per workload

Each workload gets its own pool, replica count and quota, and a StorageClass pointing at it:

| Pool | Used by | Replicas | Quota (start) |
| --- | --- | --- | --- |
| `pg-pool` | PostgreSQL (CloudNativePG already replicates) | 2 | size of the data × 3 |
| `nats-pool` | NATS JetStream (NATS already replicates, R3) | 2 | streams' limits × 1.5 |
| `monitoring-pool` | Prometheus (data can be re-scraped) | 2 | 12Gi for 7 days |

```yaml
apiVersion: ceph.rook.io/v1
kind: CephBlockPool
metadata: { name: monitoring-pool, namespace: rook-ceph }
spec:
  failureDomain: host
  replicated: { size: 2 }
  quotas: { maxSize: 12Gi }
---
apiVersion: storage.k8s.io/v1
kind: StorageClass
metadata: { name: rook-ceph-block-monitoring }
provisioner: rook-ceph.rbd.csi.ceph.com
parameters:
  clusterID: rook-ceph
  pool: monitoring-pool
  imageFormat: "2"
  imageFeatures: layering,fast-diff,object-map,deep-flatten,exclusive-lock
  csi.storage.k8s.io/provisioner-secret-name: rook-csi-rbd-provisioner
  csi.storage.k8s.io/provisioner-secret-namespace: rook-ceph
  csi.storage.k8s.io/controller-expand-secret-name: rook-csi-rbd-provisioner
  csi.storage.k8s.io/controller-expand-secret-namespace: rook-ceph
  csi.storage.k8s.io/node-stage-secret-name: rook-csi-rbd-node
  csi.storage.k8s.io/node-stage-secret-namespace: rook-ceph
  csi.storage.k8s.io/fstype: ext4
reclaimPolicy: Retain
allowVolumeExpansion: true
volumeBindingMode: WaitForFirstConsumer
mountOptions: [discard]       # deleted data goes back to the pool
```

## Things worth knowing

- **Volumes are thin.** A 10Gi volume uses only what is written. Without the `discard` mount option,
  deleted files stay allocated in Ceph: add it to the StorageClass from the start. For an existing
  volume, patch its PV (`spec.mountOptions: [discard]`), restart the pod, and run `fstrim -av` once on
  the node.
- **StorageClass fields can't be edited.** To change one, delete it and apply it again; existing
  volumes are not affected.
- **`reclaimPolicy: Retain`** keeps a volume's data after its claim is deleted (`Released` PVs). Delete
  the PV yourself once you are sure, or the space stays used.
- **A quota below what a pool stores blocks writes.** Lower quotas only after `ceph df` shows the data
  has shrunk.

```bash
kubectl -n rook-ceph exec deploy/rook-ceph-tools -- ceph status
kubectl -n rook-ceph exec deploy/rook-ceph-tools -- ceph df          # STORED per pool, MAX AVAIL
kubectl get pv | grep -v Bound                                       # Released volumes still holding space
```
