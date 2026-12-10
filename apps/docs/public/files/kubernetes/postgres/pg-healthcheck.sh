#!/usr/bin/env bash
# pg-healthcheck.sh - health check for Ceph, the pg-main Postgres cluster,
# its backups to Garage, and the pooler.
# Run on the Linux backup host: needs kubectl (+ the cnpg plugin),
# jq (optional, for Ceph usage) and docker (optional, for the Garage checks).
# Exit code: 0 = all OK, 1 = warnings, 2 = failures.
set -uo pipefail

NS=postgres
CLUSTER=pg-main
DB=platform
INSTANCES=3
MAX_BACKUP_AGE_DAYS=8      # weekly base backups + 1 day margin
DISK_WARN_PCT=80
CEPH_FAIL_PCT=70
GARAGE_DIR=/srv/garage
BUCKET=pg-backups

FAILS=0; WARNS=0
ok()   { printf '  \033[32mOK\033[0m    %s\n' "$1"; }
warn() { printf '  \033[33mWARN\033[0m  %s\n' "$1"; WARNS=$((WARNS+1)); }
fail() { printf '  \033[31mFAIL\033[0m  %s\n' "$1"; FAILS=$((FAILS+1)); }
tools() { kubectl -n rook-ceph exec deploy/rook-ceph-tools -- "$@" 2>/dev/null; }

# ---------------------------------------------------------------- Ceph
echo "== Ceph"
HEALTH=$(tools ceph health | head -1)
case "$HEALTH" in
  HEALTH_OK*)   ok   "ceph: $HEALTH" ;;
  HEALTH_WARN*) warn "ceph: $HEALTH" ;;
  *)            fail "ceph: ${HEALTH:-unreachable}" ;;
esac

if command -v jq >/dev/null; then
  RAW=$(tools ceph df -f json | jq -r '(.stats.total_used_raw_ratio*100)|floor' 2>/dev/null)
  if [ -z "$RAW" ]; then warn "could not read Ceph usage"
  elif [ "$RAW" -ge "$CEPH_FAIL_PCT" ]; then fail "Ceph raw usage ${RAW}% (act at ${CEPH_FAIL_PCT}%)"
  else ok "Ceph raw usage ${RAW}%"; fi
else
  warn "jq not installed, skipping Ceph usage (sudo apt install jq)"
fi

# ---------------------------------------------------------------- Postgres
echo "== Postgres cluster $CLUSTER"
get() { kubectl -n "$NS" get cluster "$CLUSTER" -o jsonpath="$1" 2>/dev/null; }
PHASE=$(get '{.status.phase}')
READY=$(get '{.status.readyInstances}')
PRIMARY=$(get '{.status.currentPrimary}')

[ "$PHASE" = "Cluster in healthy state" ] && ok "status: $PHASE" || fail "status: ${PHASE:-unknown}"
[ "${READY:-0}" -eq "$INSTANCES" ] && ok "ready instances: $READY/$INSTANCES" \
                                   || fail "ready instances: ${READY:-0}/$INSTANCES"

psqlp() { kubectl -n "$NS" exec "$PRIMARY" -c postgres -- psql -tAq -d "$DB" -c "$1" 2>/dev/null; }

if [ -n "$PRIMARY" ] && [ "$(psqlp 'SELECT pg_is_in_recovery()')" = "f" ]; then
  ok "primary $PRIMARY accepts writes"

  STREAM=$(psqlp "SELECT count(*) FROM pg_stat_replication WHERE state='streaming'")
  [ "${STREAM:-0}" -eq $((INSTANCES-1)) ] && ok "streaming replicas: $STREAM" \
    || fail "streaming replicas: ${STREAM:-0} (expected $((INSTANCES-1)))"

  SYNC=$(psqlp "SELECT count(*) FROM pg_stat_replication WHERE sync_state IN ('sync','quorum')")
  [ "${SYNC:-0}" -ge 1 ] && ok "synchronous standbys: $SYNC" \
    || fail "no synchronous standby, commits may hang"

  for d in /var/lib/postgresql/data /var/lib/postgresql/wal; do
    PCT=$(kubectl -n "$NS" exec "$PRIMARY" -c postgres -- df --output=pcent "$d" 2>/dev/null | tail -1 | tr -dc '0-9')
    if [ -z "$PCT" ]; then warn "could not read disk usage of $d"
    elif [ "$PCT" -ge "$DISK_WARN_PCT" ]; then fail "$d is ${PCT}% full"
    else ok "$d ${PCT}% used"; fi
  done
else
  fail "primary ${PRIMARY:-unknown} not writable or unreachable"
fi

# ---------------------------------------------------------------- Backups
echo "== Backups"
STATUS=$(kubectl cnpg status "$CLUSTER" -n "$NS" 2>/dev/null)

grep -Eq 'Working WAL archiving:[[:space:]]+OK' <<<"$STATUS" \
  && ok "WAL archiving to Garage working" || fail "WAL archiving NOT working"

WAITING=$(grep -E 'WALs waiting to be archived' <<<"$STATUS" | tr -dc '0-9')
[ "${WAITING:-0}" -le 5 ] && ok "WALs waiting to be archived: ${WAITING:-0}" \
                          || warn "WALs waiting to be archived: $WAITING"

grep -q 'No recovery window' <<<"$STATUS" \
  && fail "no recovery window (no base backup yet?)" || ok "recovery window present"

LAST=$(kubectl -n "$NS" get backups --sort-by=.metadata.creationTimestamp \
  -o jsonpath='{range .items[-1:]}{.status.phase}{" "}{.status.stoppedAt}{end}' 2>/dev/null)
BPHASE=${LAST%% *}; STOPPED=${LAST#* }
if [ -z "$LAST" ]; then
  fail "no Backup objects found"
elif [ "$BPHASE" = "completed" ]; then
  AGE=$(( ( $(date +%s) - $(date -d "$STOPPED" +%s) ) / 86400 ))
  [ "$AGE" -le "$MAX_BACKUP_AGE_DAYS" ] && ok "latest base backup completed ${AGE}d ago" \
                                         || fail "latest base backup is ${AGE}d old"
elif [ "$BPHASE" = "running" ] || [ "$BPHASE" = "started" ]; then
  warn "a base backup is running right now"
else
  fail "latest base backup phase: ${BPHASE:-unknown}"
fi

# ---------------------------------------------------------------- Pooler
echo "== Pooler"
PR=$(kubectl -n "$NS" get deploy "${CLUSTER}-pooler-rw" -o jsonpath='{.status.readyReplicas}' 2>/dev/null)
[ "${PR:-0}" -ge 1 ] && ok "pooler ready replicas: $PR" || warn "pooler not ready or not installed"

# ---------------------------------------------------------------- Storage leftovers
echo "== Storage"
REL=$(kubectl get pv --no-headers 2>/dev/null | awk '$5=="Released"{print $1" ("$6")"}')
if [ -n "$REL" ]; then
  warn "Released PVs still holding Ceph space:"
  sed 's/^/          /' <<<"$REL"
else
  ok "no leftover Released PVs"
fi

# ---------------------------------------------------------------- Garage
echo "== Garage (backup host)"
if command -v docker >/dev/null && [ "$(docker inspect -f '{{.State.Running}}' garage 2>/dev/null)" = "true" ]; then
  ok "garage container running"
  PCT=$(df --output=pcent "$GARAGE_DIR" 2>/dev/null | tail -1 | tr -dc '0-9')
  if [ -z "$PCT" ]; then warn "could not read disk usage of $GARAGE_DIR"
  elif [ "$PCT" -ge "$DISK_WARN_PCT" ]; then fail "$GARAGE_DIR disk ${PCT}% full"
  else ok "$GARAGE_DIR disk ${PCT}% used"; fi
  docker exec garage /garage bucket info "$BUCKET" 2>/dev/null | grep -iE 'size|objects' | sed 's/^/          /'
else
  warn "garage container not found (run on the backup host for these checks)"
fi

# ---------------------------------------------------------------- Result
echo
if   [ "$FAILS" -gt 0 ]; then echo "RESULT: $FAILS failure(s), $WARNS warning(s)"; exit 2
elif [ "$WARNS" -gt 0 ]; then echo "RESULT: OK with $WARNS warning(s)"; exit 1
else echo "RESULT: all checks passed"; exit 0; fi
