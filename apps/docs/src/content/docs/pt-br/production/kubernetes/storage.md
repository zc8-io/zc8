---
title: Armazenamento (Rook-Ceph)
description: Armazenamento em bloco replicado, com um pool, uma cota e uma StorageClass por carga.
---

As partes com estado do zc8 (PostgreSQL, NATS JetStream, Prometheus) usam volumes de bloco Ceph RBD pelo
Rook.

## Rook-Ceph

Instale o operador Rook e um `CephCluster` seguindo o guia do Rook (testado com **Rook v1.19.0**). Use
discos brutos em pelo menos três workers; o Ceph guarda cópias em hosts diferentes. Instale o toolbox
(`rook-ceph-tools`) para os comandos `ceph`.

Se você não usa CephFS, desligue o driver dele para que não rode em todos os nós:

```bash
helm upgrade rook-ceph rook-release/rook-ceph -n rook-ceph --version v1.19.0 --reuse-values \
  --set csi.enableCephfsDriver=false
```

## Um pool por carga

Cada carga tem seu pool, número de réplicas e cota, e uma StorageClass apontando para ele:

| Pool | Usado por | Réplicas | Cota (inicial) |
| --- | --- | --- | --- |
| `pg-pool` | PostgreSQL (o CloudNativePG já replica) | 2 | tamanho dos dados × 3 |
| `nats-pool` | NATS JetStream (o NATS já replica, R3) | 2 | limites dos streams × 1,5 |
| `monitoring-pool` | Prometheus (os dados podem ser coletados de novo) | 2 | 12Gi para 7 dias |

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
mountOptions: [discard]       # dados apagados voltam para o pool
```

## Vale saber

- **Os volumes são thin.** Um volume de 10Gi usa só o que foi escrito. Sem a opção de montagem `discard`,
  arquivos apagados continuam alocados no Ceph: coloque-a na StorageClass desde o início. Para um volume
  existente, aplique um patch no PV (`spec.mountOptions: [discard]`), reinicie o pod e rode `fstrim -av`
  uma vez no nó.
- **Campos de StorageClass não podem ser editados.** Para mudar um, apague e aplique de novo; volumes
  existentes não são afetados.
- **`reclaimPolicy: Retain`** mantém os dados de um volume depois que o claim é apagado (PVs `Released`).
  Apague o PV você mesmo quando tiver certeza, ou o espaço continua ocupado.
- **Uma cota abaixo do que o pool guarda bloqueia escritas.** Só reduza cotas depois que `ceph df` mostrar
  que os dados diminuíram.

```bash
kubectl -n rook-ceph exec deploy/rook-ceph-tools -- ceph status
kubectl -n rook-ceph exec deploy/rook-ceph-tools -- ceph df          # STORED por pool, MAX AVAIL
kubectl get pv | grep -v Bound                                       # volumes Released ainda ocupando espaço
```
