#!/usr/bin/env bash
# Read-only check of what the cluster has before installing / upgrading kube-prometheus-stack.
# Changes nothing. Run on ${ADMIN_HOST} (kubectl + helm configured):   bash check-cluster.sh 2>&1 | tee check.txt
set -u
h() { printf '\n=== %s\n' "$*"; }

h "Nodes"
kubectl get nodes -o wide

h "Where Ceph's RBD node plugin runs (a Ceph volume can attach on these nodes) and where the OSDs (disks) are"
# Names differ by Rook version: csi-rbdplugin-xxxxx (classic) or rook-ceph.rbd.csi.ceph.com-nodeplugin-xxxxx (ceph-csi-operator).
kubectl get pods -A -o wide 2>/dev/null | grep -E 'NAMESPACE|rbd' | grep -viE 'provisioner|ctrlplugin'
kubectl -n rook-ceph get pods -o wide 2>/dev/null | grep -E 'NAME|rook-ceph-osd-[0-9]' 

h "Ceph health and free space"
kubectl -n rook-ceph exec deploy/rook-ceph-tools -- ceph status 2>/dev/null | sed -n '1,12p'
kubectl -n rook-ceph exec deploy/rook-ceph-tools -- ceph df 2>/dev/null
kubectl -n rook-ceph exec deploy/rook-ceph-tools -- ceph osd df tree 2>/dev/null

h "Ceph block pools (quotas, replicas)"
kubectl -n rook-ceph get cephblockpool -o custom-columns=NAME:.metadata.name,SIZE:.spec.replicated.size,QUOTA:.spec.quotas.maxSize,PHASE:.status.phase

h "Storage classes"
kubectl get storageclass

h "Monitoring already installed?"
helm list -A 2>/dev/null | grep -Ei 'NAME|kps|prometheus' || echo "(no prometheus releases)"
kubectl get ns monitoring 2>/dev/null || echo "(no monitoring namespace)"
kubectl -n monitoring get pods,pvc -o wide 2>/dev/null
kubectl get crd 2>/dev/null | grep -c monitoring.coreos.com | sed 's/^/monitoring.coreos.com CRDs: /'
kubectl get podmonitors,servicemonitors -A 2>/dev/null | head -30

h "Prometheus's real disk use (TSDB blocks + WAL) and series count"
for q in 'prometheus_tsdb_storage_blocks_bytes' 'prometheus_tsdb_wal_storage_size_bytes' 'prometheus_tsdb_head_series' 'prometheus_tsdb_lowest_timestamp_seconds'; do
  printf '%s: ' "$q"
  kubectl -n monitoring exec sts/prometheus-kps-prometheus -c prometheus -- promtool query instant http://localhost:9090 "$q" 2>/dev/null | sed -E 's/.*=> //' | head -1
done

h "Requested vs allocatable on each worker (Prometheus requests 100m CPU / 1Gi; it prefers worker-4)"
for n in $(kubectl get nodes -o name | grep -i worker); do
  echo "--- ${n#node/}"
  kubectl describe "$n" | sed -n '/Allocatable:/,/System Info:/p' | grep -E '^\s+(cpu|memory):' | head -2 | sed 's/^/allocatable /'
  kubectl describe "$n" | sed -n '/Allocated resources:/,/Events:/p' | grep -E '^\s+(cpu|memory)\s'
done

h "NetworkPolicies (namespaces that must let 'monitoring' scrape them)"
kubectl get networkpolicy -A

h "Grafana that will read Prometheus"
kubectl get svc -A 2>/dev/null | grep -i grafana
