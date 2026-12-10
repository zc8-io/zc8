#!/bin/sh
# Runs infra/nats/reference/03-streams.sh (the storage source of truth)
# against the now-running, now-authenticated nats service. 03-streams.sh calls the bare `nats`
# CLI with no flags, so a context is set up first rather than editing the script.
set -eu

nats context save default --server "$NATS_URL" --creds "$NATS_CREDS" --select >/dev/null

sh /reference/03-streams.sh

# D18 (apps/docs/src/content/docs/engineering/decisions.md): DATA moved from telemetry.data.> to data.>. 03-streams.sh skips
# streams that already exist, so a stack created before the rename gets its subjects edited here
# (matched on the prefix: the JSON escapes ">" as \u003e).
# Messages already stored keep their old subjects and age out (72h); consumers are recreated with
# the new filters by their services (CreateOrUpdateConsumer).
if nats stream info DATA --json 2>/dev/null | grep -q '"telemetry\.data\.'; then
  nats stream edit DATA --subjects 'data.>' --force >/dev/null
  echo "stream DATA: subjects telemetry.data.> -> data.> (D18)"
fi
