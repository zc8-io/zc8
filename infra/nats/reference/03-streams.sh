#!/usr/bin/env sh
# zc8 JetStream layout (RFC subjects). Source of truth for stream config — keep in Git.
# Run inside nats-box (default context = APP admin):
#   kubectl -n nats exec -i deploy/nats-box -- sh -s < 03-streams.sh
#
# Core-only subjects (never stored): rt.> (live dashboards), pub.> (public dashboards),
# cmd.> (dispatcher → device), evt.> (online/offline events).
#
# Per-server disk reserved (R3 = on every server):
#   INGEST 1GiB + DATA 2GiB + COMMANDS 64MiB + GAPS 64MiB + LNS 256MiB ≈ 3.4GiB  (< 13G max_file_store)
# Per-server memory: LAST 128MiB (+ SVC 32MiB on one server)    (< 256Mi max_memory_store)
#
# Idempotent: existing streams/buckets are skipped. Change them with `nats stream edit`
# and update this file in the same commit. Any other error stops the script.
set -eu

# STREAM_REPLICAS: 3 on the production cluster (R3, the default); 1 on a single-node install
# (Raspberry Pi / VM, deploy/node -- DECISIONS.md D48), where a 3-replica stream can't exist.
R="${STREAM_REPLICAS:-3}"
# DATA_MAX_AGE / DATA_MAX_BYTES: a managed site keeps DATA longer -- it is the relay's automatic catch-up window
# (D95: 168h, bytes sized for it). Set on an existing install, the stream is edited to them.
DATA_AGE="${DATA_MAX_AGE:-72h}"
DATA_BYTES="${DATA_MAX_BYTES:-2GiB}"

stream() { name=$1; shift
  if nats stream info "$name" >/dev/null 2>&1; then echo "stream $name exists, skipping"
  else nats stream add "$name" "$@" >/dev/null && echo "stream $name created"; fi; }
kv() { name=$1; shift
  if nats kv info "$name" >/dev/null 2>&1; then echo "kv $name exists, skipping"
  else nats kv add "$name" "$@" >/dev/null && echo "kv $name created"; fi; }

# ingest.{org}.{device} — every input, as received. Devices publish plainly (the stream
# stores it; no ack to the device); input adapters publish with ack, and only then
# acknowledge upstream (HTTP 2xx, MQTT PUBACK). Nats-Msg-Id = {device}-{seq} or the
# envelope's ULID. Read by the parser's durable consumer "parser"; kept for replay.
# (Replaces RAW / telemetry.raw.>, Nov 2026.)
stream INGEST \
  --subjects 'ingest.>' \
  --storage file --replicas "$R" --retention limits --discard old \
  --max-age 48h --max-bytes 1GiB --max-msg-size 1MiB \
  --dupe-window 2m --compression s2 \
  --defaults

# data.{org}.{team}.{vis}.{device} — decoded SignalBatch (one per device per
# ~33ms window). Read by outputs, alerts and the API's backfill (direct get).
stream DATA \
  --subjects 'data.>' \
  --storage file --replicas "$R" --retention limits --discard old \
  --max-age "$DATA_AGE" --max-bytes "$DATA_BYTES" --max-msg-size 1MiB \
  --dupe-window 30s --compression s2 --allow-direct \
  --defaults
if [ -n "${DATA_MAX_AGE:-}${DATA_MAX_BYTES:-}" ]; then
  nats stream edit DATA --max-age "$DATA_AGE" --max-bytes "$DATA_BYTES" -f >/dev/null && echo "stream DATA: $DATA_AGE / $DATA_BYTES"
fi

# commands.{org}.{device} — written by the API (Nats-Msg-Id = command id,
# Nats-TTL = command expiry), delivered by the dispatcher via request-reply on cmd.>.
stream COMMANDS \
  --subjects 'commands.>' \
  --storage file --replicas "$R" --retention limits --discard old \
  --max-age 1h --max-bytes 64MiB --max-msg-size 64KiB \
  --dupe-window 2m --allow-msg-ttl \
  --defaults

# svc.{service}.{instance} — service heartbeats: disposable, latest only.
stream SVC \
  --subjects 'svc.>' \
  --storage memory --replicas 1 --retention limits --discard old \
  --max-age 5m --max-bytes 32MiB --max-msgs-per-subject 1 \
  --defaults

# lns.{org}.{server}.up.{deveui} — network-server messages that arrive over NATS's own MQTT
# listener (DECISIONS.md D53: a ThingPark connection publishes with QoS 1 to MQTT topic
# lns/{org}/{server}/up/{DevEUI}, authenticated by its zl1_ token). Stored so nothing is lost while
# services/input/lns restarts; its durable consumer "lns" reads them. lns.*.*.down.> (downlinks
# zc8 publishes for ThingPark to pick up) are not stored here: MQTT QoS 1 sessions keep those.
stream LNS \
  --subjects 'lns.*.*.up.>' \
  --storage file --replicas "$R" --retention limits --discard old \
  --max-age 48h --max-bytes 256MiB --max-msg-size 256KiB \
  --dupe-window 2m --compression s2 \
  --defaults
if nats consumer info LNS lns >/dev/null 2>&1; then echo "consumer LNS/lns exists, skipping"
else nats consumer add LNS lns --pull --filter 'lns.*.*.up.>' --ack explicit --deliver all \
  --max-deliver=-1 --wait 30s --max-pending 1000 --replay instant --defaults >/dev/null && echo "consumer LNS/lns created"; fi

# LAST: key {org}.{device} -> last values (gauges, first paint).
kv LAST --replicas "$R" --storage memory --history 1 --max-bucket-size 128MiB

# GAPS: key {org}.{device} -> missing sequence ranges (drives ESP32 backfill uploads).
kv GAPS --replicas "$R" --storage file --history 1 --max-bucket-size 64MiB

nats stream ls
nats kv ls
