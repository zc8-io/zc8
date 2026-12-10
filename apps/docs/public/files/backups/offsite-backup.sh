#!/usr/bin/env bash
# Nightly off-site copy: Garage on ${ADMIN_HOST} -> SharePoint, encrypted by rclone (remote "spc").
# Step 0 makes a new age-encrypted backup of the NATS keys (_storage/nats/.nsc + out) when
# they changed since the last one (age needs only the PUBLIC key, so no secret is stored).
#   pg-backups   (CloudNativePG base backups + WAL)   -> spc:pg-backups
#   nats-backups (NATS GAPS snapshot, stream configs) -> spc:nats-backups
#   _storage/nats/backups/zc8-nsc-*.tar.gz.age (NATS keys, age-encrypted) -> spc:nsc
# Copies only (never mirrors deletions), so a wiped or broken Garage can't empty the
# off-site copy. Off-site files older than KEEP_DAYS are removed afterwards.
# Exit: 0 OK, 1 warning, 2 failure (same as the health checks).
#
# Needs: rclone >= 1.68 with remote "spc" (crypt over sp:${OFFSITE_FOLDER}) and
# ~/.config/offsite-backup.env (chmod 600) with a READ-ONLY Garage key:
#   GARAGE_ACCESS_KEY_ID=GK...
#   GARAGE_SECRET_ACCESS_KEY=...
# Lives in k8s/_storage/offsite; cron at 00:00, after the in-cluster backups (README there):
#   0 0 * * * $K/_storage/offsite/offsite-backup.sh >> $K/_storage/logs/offsite-backup.log 2>&1
set -uo pipefail
umask 077                              # backups and temp files readable only by this user

ENV_FILE=${ENV_FILE:-$HOME/.config/offsite-backup.env}
GARAGE_ENDPOINT=${GARAGE_ENDPOINT:-http://${ADMIN_HOST_IP}:3900}
DEST=${DEST:-spc:}
KEEP_DAYS=${KEEP_DAYS:-30}            # off-site retention (Garage keeps 7d pg / 14d nats)
K8S_DIR=${K8S_DIR:?set K8S_DIR: the runbooks folder on the admin host (site values)}
NSC_GLOB=${NSC_GLOB:-$K8S_DIR/_storage/nats/backups/zc8-nsc-*.tar.gz.age}
NSC_MAX_AGE_DAYS=${NSC_MAX_AGE_DAYS:-90}
NATS_DIR=${NATS_DIR:-$K8S_DIR/_storage/nats}
AGE_RECIPIENT=${AGE_RECIPIENT:-age13566dplgp8pmnjt252klw7g47r5xtd6uf07xt7nak3wjlxlx8gksem8an3}
DRY=${DRY_RUN:+--dry-run}

status=0
say()  { echo "$(date '+%F %T') $*"; }
warn() { say "WARN  $*"; [ $status -lt 1 ] && status=1; }
fail() { say "FAIL  $*"; status=2; }

exec 9>"${TMPDIR:-/tmp}/offsite-backup.lock"
flock -n 9 || { say "FAIL  another run is still active"; exit 2; }

command -v rclone >/dev/null || { say "FAIL  rclone not installed"; exit 2; }
[ -r "$ENV_FILE" ] || { say "FAIL  $ENV_FILE missing"; exit 2; }
# shellcheck disable=SC1090
. "$ENV_FILE"
export RCLONE_CONFIG_GARAGE_TYPE=s3 RCLONE_CONFIG_GARAGE_PROVIDER=Other \
  RCLONE_CONFIG_GARAGE_ENDPOINT="$GARAGE_ENDPOINT" RCLONE_CONFIG_GARAGE_REGION=us-east-1 \
  RCLONE_CONFIG_GARAGE_FORCE_PATH_STYLE=true \
  RCLONE_CONFIG_GARAGE_ACCESS_KEY_ID="$GARAGE_ACCESS_KEY_ID" \
  RCLONE_CONFIG_GARAGE_SECRET_ACCESS_KEY="$GARAGE_SECRET_ACCESS_KEY"

SRC=${SRC:-garage:}                    # override for tests only
LOG=$(mktemp); trap 'rm -f "$LOG"' EXIT
R=(rclone --onedrive-hard-delete --transfers 4 --checkers 8 --retries 3 --low-level-retries 10
   --stats-one-line --stats 0 -v ${DRY:+$DRY})
run() { "${R[@]}" "$@" >"$LOG" 2>&1; local rc=$?; grep -E 'ERROR|Copied|Deleted' "$LOG" | sed 's/^/      /'; return $rc; }

say "start (dest $DEST, keep ${KEEP_DAYS}d${DRY:+, DRY RUN})"

# ── 0. NATS key backup, only when .nsc/out changed ──────────────────────────
if [ -d "$NATS_DIR/.nsc" ] && command -v age >/dev/null; then
  mkdir -p "$NATS_DIR/backups"
  hash=$(cd "$NATS_DIR" && find .nsc out -type f -print0 | sort -z | xargs -0 sha256sum | sha256sum | cut -c1-64)
  last=$(cat "$NATS_DIR/backups/.last-hash" 2>/dev/null || true)
  if [ "$hash" = "$last" ]; then
    say "OK    nsc keys unchanged since last backup"
  elif [ -n "$DRY" ]; then
    say "OK    nsc keys changed: would create a new backup (dry run)"
  else
    f="$NATS_DIR/backups/zc8-nsc-$(date +%F-%H%M).tar.gz.age"
    if (cd "$NATS_DIR" && tar czf - .nsc out) | age -r "$AGE_RECIPIENT" > "$f" && [ "$(stat -c %s "$f")" -ge 1024 ]; then
      echo "$hash" > "$NATS_DIR/backups/.last-hash"
      say "OK    nsc keys changed: new backup $(basename "$f")"
    else
      rm -f "$f"; fail "nsc: creating the key backup failed"
    fi
  fi
else
  warn "nsc: $NATS_DIR/.nsc or the age command not found; key backup skipped"
fi

for bucket in pg-backups nats-backups; do
  n=$(rclone lsf -R --files-only "$SRC$bucket" 2>/dev/null | wc -l)
  if [ "$n" -eq 0 ]; then fail "$bucket: empty or unreadable in Garage"; continue; fi
  if ! run copy "$SRC$bucket" "$DEST$bucket"; then fail "$bucket: copy failed (see above)"; continue; fi
  run delete "$DEST$bucket" --min-age "${KEEP_DAYS}d" || warn "$bucket: pruning old off-site files failed"
  run rmdirs "$DEST$bucket" --leave-root || true
  say "OK    $bucket: $n objects in Garage, off-site copy up to date"
done

shopt -s nullglob
# shellcheck disable=SC2206
nsc=( $NSC_GLOB )
if [ ${#nsc[@]} -eq 0 ]; then
  warn "no NATS key backup ($NSC_GLOB) on this machine"
else
  newest=$(stat -c "%Y %n" "${nsc[@]}" | sort -rn | head -1 | cut -d" " -f2-)
  age_d=$(( ( $(date +%s) - $(stat -c %Y "$newest") ) / 86400 ))
  if [ "$(stat -c %s "$newest")" -lt 1024 ]; then
    fail "nsc: $newest is under 1 KB (empty archive?)"
  elif ! run copy "$newest" "${DEST}nsc"; then
    fail "nsc: copy failed (see above)"
  else
    say "OK    nsc: $(basename "$newest") (${age_d}d old)"
    [ "$age_d" -gt "$NSC_MAX_AGE_DAYS" ] && warn "nsc backup is ${age_d} days old; redo it after nsc changes"
  fi
fi

case $status in 0) say "done: OK";; 1) say "done: WARNINGS";; *) say "done: FAILED";; esac
exit $status
