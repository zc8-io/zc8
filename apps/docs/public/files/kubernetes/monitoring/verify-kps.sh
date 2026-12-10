#!/usr/bin/env bash
# Read-only review of the running Prometheus (release kps, namespace monitoring) against this folder's
# files (values-kps.yaml, 00-monitoring-storage.yaml). Changes nothing.
# Run on ${ADMIN_HOST}, from k8s/_monitoring (kubectl + helm configured; python3 parses the JSON):
#   bash verify-kps.sh 2>&1 | tee verify.txt
# Each line: OK = matches the repo, DIFF = differs (the hint says which README §2.3 step changes it),
# WARN = works but deserves a look, plain = information.
set -u
D=$(cd "$(dirname "$0")" && pwd)
NS=monitoring
POD=prometheus-kps-prometheus-0
PROM=/api/v1/namespaces/$NS/services/kps-prometheus:9090/proxy   # through the API server, no port-forward
TOOLS="kubectl -n rook-ceph exec deploy/rook-ceph-tools --"
PASS=0 DIFFS=0 WARNS=0

h()    { printf '\n=== %s\n' "$*"; }
ok()   { printf '  OK    %s\n' "$*"; PASS=$((PASS+1)); }
dif()  { printf '  DIFF  %s\n' "$*"; DIFFS=$((DIFFS+1)); }
warn() { printf '  WARN  %s\n' "$*"; WARNS=$((WARNS+1)); }
info() { printf '        %s\n' "$*"; }
# check <what> <expected> <actual> [hint]
check() { if [ "$3" = "$2" ]; then ok "$1: $3"; else dif "$1: cluster '${3:-<unset>}', repo '$2'${4:+  -> $4}"; fi; }
jp()   { kubectl "$@" 2>/dev/null; }
# repo values (first match in the file)
val()  { sed -n "s/^ *$1: *\([^ #]*\).*/\1/p" "$2" 2>/dev/null | head -1; }
gib()  { echo $(( ${1%Gi} * 1073741824 )); }
human(){ python3 -c 'import sys;b=float(sys.argv[1]);u=["B","KiB","MiB","GiB","TiB"];i=0
while b>=1024 and i<4: b/=1024;i+=1
print(f"{b:.1f} {u[i]}")' "${1:-0}"; }
# Prometheus instant query -> "label=value,... value" per series
pq() {
  local q; q=$(python3 -c 'import sys,urllib.parse;print(urllib.parse.quote(sys.argv[1]))' "$1")
  kubectl get --raw "$PROM/api/v1/query?query=$q" 2>/dev/null | python3 -c '
import sys,json
try: d=json.load(sys.stdin)
except Exception: sys.exit(0)
for r in d.get("data",{}).get("result",[]):
    m=r["metric"]; lab=",".join(f"{k}={v}" for k,v in sorted(m.items()) if k!="__name__")
    print(lab or "-", r["value"][1])'
}
pq1() { pq "$1" | head -1 | awk '{print $NF}'; }

kubectl get ns $NS >/dev/null 2>&1 || { echo "cannot reach the cluster or namespace $NS (kubectl context?)"; exit 1; }
command -v python3 >/dev/null || { echo "python3 is needed to parse JSON"; exit 1; }

EXP_RET=$(val retention "$D/values-kps.yaml");        EXP_RET=${EXP_RET:-7d}
EXP_RSIZE=$(val retentionSize "$D/values-kps.yaml");  EXP_RSIZE=${EXP_RSIZE:-7GB}
EXP_STORE=$(val storage "$D/values-kps.yaml");        EXP_STORE=${EXP_STORE:-10Gi}
EXP_QUOTA=$(val maxSize "$D/00-monitoring-storage.yaml"); EXP_QUOTA=${EXP_QUOTA:-12Gi}
info "repo expects: retention $EXP_RET, retentionSize $EXP_RSIZE, volume $EXP_STORE, pool quota $EXP_QUOTA, discard on SC + PV"

h "1. Helm release"
REL=$(helm -n $NS list -o json 2>/dev/null | python3 -c '
import sys,json
rs=[r for r in json.load(sys.stdin) if r["name"]=="kps"]
for r in rs: print(r["chart"], r["status"], "rev", r["revision"], "updated", r["updated"][:19])
if not rs: print("-")' 2>/dev/null)
info "$REL"
case "$REL" in
  kube-prometheus-stack-92.21.2\ deployed*) ok "chart 92.21.2, deployed" ;;
  -|"") dif "release kps not found in $NS" ;;
  *) dif "release is '$REL', repo pins kube-prometheus-stack 92.21.2 deployed" ;;
esac

h "2. Prometheus spec (what the operator was told)"
CR="prometheus kps-prometheus -n $NS"
check "retention"     "$EXP_RET"   "$(jp get $CR -o jsonpath='{.spec.retention}')"     "§2.3 step 3 (helm upgrade)"
check "retentionSize" "$EXP_RSIZE" "$(jp get $CR -o jsonpath='{.spec.retentionSize}')" "§2.3 step 3 (helm upgrade)"
check "volume request" "$EXP_STORE" "$(jp get $CR -o jsonpath='{.spec.storage.volumeClaimTemplate.spec.resources.requests.storage}')"
check "storage class" rook-ceph-block-monitoring "$(jp get $CR -o jsonpath='{.spec.storage.volumeClaimTemplate.spec.storageClassName}')"
check "cpu request"    100m "$(jp get $CR -o jsonpath='{.spec.resources.requests.cpu}')"
check "memory request" 1Gi  "$(jp get $CR -o jsonpath='{.spec.resources.requests.memory}')"
check "memory limit"   2Gi  "$(jp get $CR -o jsonpath='{.spec.resources.limits.memory}')"
check "preferred node" k8s-worker-4 "$(jp get $CR -o jsonpath='{.spec.affinity.nodeAffinity.preferredDuringSchedulingIgnoredDuringExecution[0].preference.matchExpressions[0].values[0]}')"
check "scrape interval" 30s "$(jp get $CR -o jsonpath='{.spec.scrapeInterval}')"

h "3. What the running Prometheus actually uses"
# The operator puts retention in the config file, which Prometheus reloads without a restart: runtimeinfo is
# the truth. The command-line flags (status/flags) keep the values the process started with.
RT=$(kubectl get --raw "$PROM/api/v1/status/runtimeinfo" 2>/dev/null | python3 -c 'import sys,json;d=json.load(sys.stdin)["data"];print(d.get("storageRetention",""), "|", d.get("startTime","")[:19], "|", d.get("reloadConfigSuccess"))' 2>/dev/null)
if [ -z "$RT" ]; then
  warn "could not reach Prometheus through the API server proxy ($PROM)"
else
  info "retention in effect: ${RT%% |*}   (started ${RT#* | }; last field = last config reload ok)"
  # "1w or 5GiB" vs repo "7d" / "5GB" (Prometheus reads GB as GiB, writes 7d as 1w)
  SAME=$(python3 - "${RT%% |*}" "$EXP_RET" "$EXP_RSIZE" <<'EOF'
import re,sys
U={"ms":.001,"s":1,"m":60,"h":3600,"d":86400,"w":604800,"y":31536000}
B={"B":1,"KB":1<<10,"MB":1<<20,"GB":1<<30,"TB":1<<40,"KIB":1<<10,"MIB":1<<20,"GIB":1<<30,"TIB":1<<40}
def dur(x): return sum(float(n)*U[u] for n,u in re.findall(r"([\d.]+)(ms|[smhdwy])",x))
def size(x):
    m=re.match(r"([\d.]+)\s*([A-Za-z]+)",x); return float(m.group(1))*B[m.group(2).upper()] if m else 0
rt=sys.argv[1]; t=[w for w in rt.split(" or ") if not re.search(r"[BbiI]$",w)]; z=[w for w in rt.split(" or ") if re.search(r"B$",w)]
ok_t= bool(t) and dur(t[0])==dur(sys.argv[2]); ok_z= bool(z) and size(z[0])==size(sys.argv[3])
print(("t" if ok_t else "")+("z" if ok_z else ""))
EOF
)
  case "$SAME" in *t*) ok "retention time = $EXP_RET" ;; *) dif "retention time is not $EXP_RET  -> helm upgrade (§2.3 step 3)" ;; esac
  case "$SAME" in *z*) ok "retention size = $EXP_RSIZE" ;; *) dif "retention size is not $EXP_RSIZE  -> helm upgrade (§2.3 step 3)" ;; esac
fi

h "4. Volume: PVC, PV, mount inside the pod"
PVC=$(jp -n $NS get pod $POD -o jsonpath='{.spec.volumes[?(@.persistentVolumeClaim)].persistentVolumeClaim.claimName}')
if [ -z "$PVC" ]; then dif "pod $POD or its PVC not found"; else
  check "PVC $PVC status" Bound "$(jp -n $NS get pvc "$PVC" -o jsonpath='{.status.phase}')"
  check "PVC capacity" "$EXP_STORE" "$(jp -n $NS get pvc "$PVC" -o jsonpath='{.status.capacity.storage}')"
  PV=$(jp -n $NS get pvc "$PVC" -o jsonpath='{.spec.volumeName}')
  IMG=$(jp get pv "$PV" -o jsonpath='{.spec.csi.volumeAttributes.imageName}')
  info "PV $PV, RBD image monitoring-pool/$IMG, reclaim $(jp get pv "$PV" -o jsonpath='{.spec.persistentVolumeReclaimPolicy}')"
  case "$(jp get pv "$PV" -o jsonpath='{.spec.mountOptions}')" in
    *discard*) ok "PV mountOptions has discard" ;;
    *) dif "PV mountOptions has no discard  -> §2.3 step 1 (patch PV, restart the pod)" ;;
  esac
  NODE=$(jp -n $NS get pod $POD -o jsonpath='{.spec.nodeName}')
  info "mount options (the image has no shell tools; check on the node):"
  info "  ssh $NODE \"grep $PV /proc/mounts | grep -o 'rw[^ ]*' | head -1\"    # must contain discard"
  info "filesystem: used $(human "$(pq1 'max(kubelet_volume_stats_used_bytes{persistentvolumeclaim="'"$PVC"'"})' | cut -d. -f1)") of $(human "$(pq1 'max(kubelet_volume_stats_capacity_bytes{persistentvolumeclaim="'"$PVC"'"})' | cut -d. -f1)") (what Prometheus keeps; Ceph 'USED' above it = not trimmed yet)"
fi

h "5. StorageClass rook-ceph-block-monitoring"
SC="storageclass rook-ceph-block-monitoring"
check "pool"          monitoring-pool "$(jp get $SC -o jsonpath='{.parameters.pool}')"
check "reclaimPolicy" Retain          "$(jp get $SC -o jsonpath='{.reclaimPolicy}')"
check "allowVolumeExpansion" true     "$(jp get $SC -o jsonpath='{.allowVolumeExpansion}')"
case "$(jp get $SC -o jsonpath='{.mountOptions}')" in
  *discard*) ok "mountOptions has discard" ;;
  *) dif "mountOptions has no discard  -> §2.3 step 2 (delete + apply the StorageClass)" ;;
esac

h "6. Ceph pool monitoring-pool"
check "CephBlockPool phase" Ready "$(jp -n rook-ceph get cephblockpool monitoring-pool -o jsonpath='{.status.phase}')"
check "replicas"            2     "$(jp -n rook-ceph get cephblockpool monitoring-pool -o jsonpath='{.spec.replicated.size}')"
check "quota (CR)" "$EXP_QUOTA" "$(jp -n rook-ceph get cephblockpool monitoring-pool -o jsonpath='{.spec.quotas.maxSize}')" "§2.3 step 2 (apply 00-monitoring-storage.yaml)"
QB=$($TOOLS ceph osd pool get-quota monitoring-pool -f json 2>/dev/null | python3 -c 'import sys,json;print(json.load(sys.stdin)["quota_max_bytes"])' 2>/dev/null)
check "quota (what Ceph enforces, bytes)" "$(gib "$EXP_QUOTA")" "$QB"
STORED=$($TOOLS ceph df -f json 2>/dev/null | python3 -c '
import sys,json
for p in json.load(sys.stdin)["pools"]:
    if p["name"]=="monitoring-pool": s=p["stats"]; print(s["stored"], s["bytes_used"], s["max_avail"])' 2>/dev/null)
if [ -n "$STORED" ]; then
  set -- $STORED
  info "stored $(human "$1") (raw, both copies: $(human "$2")), cluster max avail for it $(human "$3")"
  if [ -n "$QB" ] && [ "$QB" -gt 0 ]; then
    PCT=$(( $1 * 100 / QB ))
    PROV=$(( $(jp get pv "${PV:-x}" -o jsonpath='{.spec.capacity.storage}' | sed 's/Gi$//' || echo 0) * 1073741824 ))
    if [ $PCT -ge 80 ] && [ "$PROV" -lt "$QB" ]; then ok "pool is ${PCT}% of its quota, but the only volume (${EXP_STORE}) can't exceed the quota"
    elif [ $PCT -ge 80 ]; then warn "pool is ${PCT}% of its quota: writes stop at 100% (raise the quota or shrink retention first)"
    else ok "pool is ${PCT}% of its quota"; fi
    [ "$1" -lt $((7 * 1073741824)) ] && info "stored < 7 GiB: §2.3 step 5 (quota 9Gi) is safe now" \
                                     || info "stored >= 7 GiB: keep the quota above it; don't do §2.3 step 5 yet"
  fi
else warn "could not read ceph df (rook-ceph-tools)"; fi
[ -n "${IMG:-}" ] && info "rbd du: $($TOOLS rbd du "monitoring-pool/$IMG" 2>/dev/null | tail -1)   (PROVISIONED vs USED: thin volume)"
info "ceph health: $($TOOLS ceph health 2>/dev/null)"

h "7. Pods and placement"
kubectl -n $NS get pods -o wide 2>/dev/null | awk 'NR==1 || /prometheus-kps|alertmanager|operator|kube-state/' | sed 's/^/        /'
for p in $POD alertmanager-kps-alertmanager-0; do
  N=$(jp -n $NS get pod "$p" -o jsonpath='{.spec.nodeName}')
  [ "$N" = k8s-worker-4 ] && ok "$p on $N" || warn "$p on '${N:-?}' (preferred k8s-worker-4: full, or not rescheduled yet)"
done
R=$(jp -n $NS get pod $POD -o jsonpath='{.status.containerStatuses[?(@.name=="prometheus")].restartCount}')
L=$(jp -n $NS get pod $POD -o jsonpath='{.status.containerStatuses[?(@.name=="prometheus")].lastState.terminated.reason}')
[ "${R:-0}" -eq 0 ] && ok "prometheus container: 0 restarts" || warn "prometheus container: $R restarts, last reason '${L:-?}'"
DS=$(jp -n $NS get ds kps-prometheus-node-exporter -o jsonpath='{.status.desiredNumberScheduled} {.status.numberReady}')
NODES=$(kubectl get nodes --no-headers 2>/dev/null | wc -l | tr -d ' ')
set -- $DS
[ "${1:-0}" = "$NODES" ] && [ "${2:-0}" = "$NODES" ] && ok "node-exporter ready on $NODES/$NODES nodes" || warn "node-exporter desired ${1:-?} ready ${2:-?}, nodes $NODES"

h "8. Disabled on purpose (kubespray binds these to 127.0.0.1; Grafana lives in prod-monitoring)"
SM=$(kubectl -n $NS get servicemonitor -o name 2>/dev/null | grep -E 'etcd|scheduler|controller-manager|kube-proxy')
[ -z "$SM" ] && ok "no etcd/scheduler/controller-manager/kube-proxy ServiceMonitors" || dif "unexpected: $SM"
GF=$(kubectl -n $NS get deploy -o name 2>/dev/null | grep -i grafana)
[ -z "$GF" ] && ok "no Grafana in $NS" || dif "Grafana deployed in $NS: $GF (grafana.enabled should be false)"

h "9. Data: how much history, how big, memory"
DAYS=$(pq1 '(time() - prometheus_tsdb_lowest_timestamp_seconds) / 86400')
info "oldest sample: $(printf '%.1f' "${DAYS:-0}") days ago (retention ${EXP_RET}: expect <= $(( ${EXP_RET%d} + 1 )) days once applied)"
info "TSDB blocks $(human "$(pq1 'prometheus_tsdb_storage_blocks_bytes')"), WAL $(human "$(pq1 'prometheus_tsdb_wal_storage_size_bytes')"), head series $(pq1 'prometheus_tsdb_head_series')"
info "ingest: $(printf '%.0f' "$(pq1 'rate(prometheus_tsdb_head_samples_appended_total[5m])' || echo 0)") samples/s"
MEM=$(pq1 'max(container_memory_working_set_bytes{namespace="monitoring",pod="'$POD'",container="prometheus"})')
if [ -n "$MEM" ]; then
  PCT=$(python3 -c "print(int(float('$MEM')*100/(2*1073741824)))")
  [ "$PCT" -lt 80 ] && ok "memory $(human "${MEM%.*}") = ${PCT}% of the 2Gi limit" || warn "memory $(human "${MEM%.*}") = ${PCT}% of the 2Gi limit (OOM risk)"
fi

h "10. Scrape targets (1 = every target of the job up)"
pq 'sum by (job) (up) / count by (job) (up)' | while read -r lab v; do
  case "$v" in 1) ok "${lab#job=}" ;; *) warn "${lab#job=}: $v of its targets up" ;; esac
done
pq 'up == 0' | sed 's/^/        down: /'

h "11. Firing alerts (Watchdog and InfoInhibitor always fire: that is normal)"
pq 'count by (alertname, severity, namespace, pod, statefulset, poddisruptionbudget) (ALERTS{alertstate="firing", alertname!~"Watchdog|InfoInhibitor"})' | sed 's/^/        /'

h "12. What a helm upgrade with values-kps.yaml would change (needs the helm-diff plugin)"
if helm plugin list 2>/dev/null | grep -q '^diff'; then
  helm diff upgrade kps prometheus-community/kube-prometheus-stack -n $NS --version 92.21.2 \
    -f "$D/values-kps.yaml" --context 2 2>&1 | sed 's/^/        /'
  info "(empty = the release already matches values-kps.yaml)"
else
  info "helm-diff not installed. Without it, compare the user values by eye:"
  info "  helm -n $NS get values kps | grep -E 'retention|storage:|cpu|memory'"
fi

h "13. Alertmanager: who gets notified"
AMC=$(kubectl get --raw "/api/v1/namespaces/$NS/services/kps-alertmanager:9093/proxy/api/v2/status" 2>/dev/null | python3 -c '
import sys,json,re
cfg=json.load(sys.stdin)["config"]["original"]
names=re.findall(r"^- name: *[\x27\"]?([^\x27\"\n]+)", cfg, re.M)
real=[n for n in names if n!="null"]
print(" ".join(real) if real else "-")' 2>/dev/null)
case "$AMC" in
  "") warn "could not read Alertmanager status" ;;
  -) warn "no receiver configured: alerts fire (section 11) but nobody is notified  -> README §6" ;;
  *) ok "receivers: $AMC" ;;
esac

h "14. Cluster hygiene (every namespace)"
PODS_F=$(mktemp); trap 'rm -f "$PODS_F"' EXIT
kubectl get pods -A -o json >"$PODS_F" 2>/dev/null
PODS=$(cat "$PODS_F")
BAD=$(printf '%s' "$PODS" | python3 -c '
import sys,json
for p in json.load(sys.stdin)["items"]:
    ph=p["status"].get("phase"); m=p["metadata"]
    if ph=="Succeeded": continue
    cs=p["status"].get("containerStatuses",[])
    bad=[c for c in cs if not c.get("ready")]
    if ph!="Running" or bad:
        why=",".join(c["name"]+":"+((c.get("state",{}).get("waiting") or {}).get("reason") or "not ready") for c in bad) if bad else ph
        print(m["namespace"]+"/"+m["name"], why)' 2>/dev/null)
[ -z "$BAD" ] && ok "every pod Running and ready" || printf '%s\n' "$BAD" | while read -r l; do warn "pod $l"; done
LATEST=$(printf '%s' "$PODS" | python3 -c '
import sys,json
seen=set()
for p in json.load(sys.stdin)["items"]:
    for c in p["spec"].get("containers",[])+p["spec"].get("initContainers",[]):
        img=c["image"]; last=img.rsplit("/",1)[-1]
        if (img.endswith(":latest") or (":" not in last and "@" not in last)) and img not in seen:
            seen.add(img); print(p["metadata"]["namespace"], img)' 2>/dev/null)
[ -z "$LATEST" ] && ok "no image on :latest" || printf '%s\n' "$LATEST" | while read -r l; do warn "unpinned image (a restart can pull another version): $l"; done
PVS=$(kubectl get pv -o json 2>/dev/null | python3 -c '
import sys,json
for v in json.load(sys.stdin)["items"]:
    ph=v["status"].get("phase")
    if ph!="Bound":
        c=v["spec"].get("claimRef") or {}
        print(v["metadata"]["name"], ph, v["spec"]["capacity"]["storage"], v["spec"].get("storageClassName",""), "was", c.get("namespace","")+"/"+c.get("name",""))' 2>/dev/null)
[ -z "$PVS" ] && ok "every PV Bound (no Released volume holding Ceph space)" || printf '%s\n' "$PVS" | while read -r l; do warn "PV $l  (Retain: data stays in Ceph until the PV is deleted)"; done
ORPH=$(python3 -c '
import sys,json,subprocess
pods=json.load(open(sys.argv[1]))["items"]
used={(p["metadata"]["namespace"],v["persistentVolumeClaim"]["claimName"]) for p in pods for v in p["spec"].get("volumes",[]) if "persistentVolumeClaim" in v}
pvc=json.loads(subprocess.run(["kubectl","get","pvc","-A","-o","json"],capture_output=True,text=True).stdout or "{\"items\":[]}")["items"]
for c in pvc:
    k=(c["metadata"]["namespace"],c["metadata"]["name"])
    if k not in used: print(k[0]+"/"+k[1], c["spec"]["resources"]["requests"]["storage"])' "$PODS_F" 2>/dev/null)
[ -z "$ORPH" ] && ok "every PVC is mounted by a pod" || printf '%s\n' "$ORPH" | while read -r l; do info "PVC not mounted by any pod: $l  (backup jobs mount theirs only while running)"; done
for gone in "ns test-kafka" "ns prod-cache" "-n racing deploy telegraf-kafka-influxdb-deployment"; do   # cleanup Dec 2026
  kubectl get $gone >/dev/null 2>&1 && warn "still present: $gone" || ok "removed: $gone"
done
info "Ceph pools (STORED = real data, before copies):"
$TOOLS ceph df 2>/dev/null | sed -n '/--- POOLS ---/,$p' | sed 's/^/          /'
info "ceph health: $($TOOLS ceph health 2>/dev/null)"

printf '\n=== Summary: %d OK, %d DIFF, %d WARN\n' $PASS $DIFFS $WARNS
[ $DIFFS -gt 0 ] && echo "DIFF lines say which README §2.3 step brings the cluster to the repo's values."
exit 0
