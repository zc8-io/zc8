#!/bin/bash
set -euo pipefail

# Idempotent: bucket create / key import tolerate "already exists" (|| true); layout
# assign/apply only runs if the node has no role yet. Safe to depend_on every `docker compose
# up`, same pattern as ../nats-init/entrypoint.sh.
#
# KEY_ID/KEY_SECRET are fixed, committed local-dev fixtures (see infra/garage/garage.toml's own
# comment on this convention) -- Garage enforces its own formats, found empirically: a key id
# must be "GK" + 24 hex chars, a secret must be 64 hex chars, or `key import` rejects them.
BUCKET=uploads
KEY_ID=GKa1b2c3d4e5f6a1b2c3d4e5f6
KEY_SECRET=ad59312d1d7f1e007e0e43253a45ecd6e71316e801efe7dd464bdb2ab8fe33f9

echo "waiting for garage's node key to exist..."
until [ -f /data/meta/node_key ]; do sleep 1; done

echo "resolving local node id from the shared metadata dir..."
NODE_ID=""
for _ in $(seq 1 30); do
  NODE_ID=$(/garage -c /etc/garage.toml node id 2>/dev/null | grep -oE '^[0-9a-f]{64}@' | tr -d '@' || true)
  [ -n "$NODE_ID" ] && break
  sleep 1
done
if [ -z "$NODE_ID" ]; then
  echo "could not resolve node id" >&2
  exit 1
fi
echo "node id: $NODE_ID"

echo "resolving garage's address on the compose network..."
GARAGE_IP=""
for _ in $(seq 1 30); do
  GARAGE_IP=$(getent hosts garage | awk '{print $1}' | head -1 || true)
  [ -n "$GARAGE_IP" ] && break
  sleep 1
done
if [ -z "$GARAGE_IP" ]; then
  echo "could not resolve garage's address" >&2
  exit 1
fi

garage() { /garage -c /etc/garage.toml --rpc-host "$NODE_ID@$GARAGE_IP:3901" "$@"; }

echo "waiting for RPC to be reachable..."
for _ in $(seq 1 30); do
  garage status >/dev/null 2>&1 && break
  sleep 1
done

if garage layout show 2>/dev/null | grep -A2 "CURRENT CLUSTER LAYOUT" | grep -q "$NODE_ID"; then
  echo "layout already assigned, skipping"
else
  echo "assigning single-node layout..."
  garage layout assign -z dc1 -c 1G "$NODE_ID"
  NEXT_VERSION=$(garage layout show 2>/dev/null | grep -oE '^Current cluster layout version: [0-9]+' | awk '{print $NF + 1}')
  garage layout apply --version "$NEXT_VERSION"
fi

# the SD-card upload bucket (local dev fixture key); a deployment without the upload service sets GARAGE_UPLOADS=false
if [ "${GARAGE_UPLOADS:-true}" = true ]; then
  garage bucket create "$BUCKET" || echo "bucket $BUCKET already exists, skipping"
  garage key import "$KEY_ID" "$KEY_SECRET" --yes -n upload-service || echo "key $KEY_ID already exists, skipping"
  garage bucket allow --read --write --owner "$BUCKET" --key "$KEY_ID"
fi

# D89: the data lake's bucket (Iceberg tables, written through the Lakekeeper catalog), its own key. The defaults are
# committed local-dev fixtures; a real install (deploy/node) sets LAKE_S3_KEY_ID/SECRET and LAKE_S3_READ_KEY_ID/SECRET.
LAKE_BUCKET=lake
LAKE_KEY_ID=${LAKE_S3_KEY_ID:-GKc0ffee00000000000000d089}
LAKE_KEY_SECRET=${LAKE_S3_SECRET:-814dd7f48c975fa144f0fa50f719772d01e40ac35aa55bbf2bd140d440b74d20}
garage bucket create "$LAKE_BUCKET" || echo "bucket $LAKE_BUCKET already exists, skipping"
garage key import "$LAKE_KEY_ID" "$LAKE_KEY_SECRET" --yes -n lake || echo "key $LAKE_KEY_ID already exists, skipping"
garage bucket allow --read --write --owner "$LAKE_BUCKET" --key "$LAKE_KEY_ID"
# ...and a read-only key for the API's queries (apps/api src/lake/duck.ts: settings lake.s3KeyId / lake.s3Secret).
LAKE_READ_KEY_ID=${LAKE_S3_READ_KEY_ID:-GKc0ffee00000000000000e089}
LAKE_READ_KEY_SECRET=${LAKE_S3_READ_SECRET:-591cdd2df1e972f6f92b18668e35047771319bfeb83ae2c34ae8ee5002c194d3}
garage key import "$LAKE_READ_KEY_ID" "$LAKE_READ_KEY_SECRET" --yes -n lake-read || echo "key $LAKE_READ_KEY_ID already exists, skipping"
garage bucket allow --read "$LAKE_BUCKET" --key "$LAKE_READ_KEY_ID"

echo "garage-init done"
