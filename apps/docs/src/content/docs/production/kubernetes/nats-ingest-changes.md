---
title: "NATS: ingest changes (Nov 2026)"
description: "What changed in the cluster's NATS when INGEST replaced RAW."
---

:::tip[Files for this page]
Served at `$DOCS/files/kubernetes/nats/` ([all files](/docs/reference/files/)). Load your [site values](/docs/production/kubernetes/site-values/) once; `zc8_fetch kubernetes/nats` downloads this folder with them filled in, and `kubectl apply -f` lines below already point at the served files.
:::

**Apply when the zc8 services that use it are ready to deploy — not before.** Nothing in
the cluster uses RAW, the parser or the adapters yet, so the order is free, but the old
`parser` creds stop matching the new design once applied.

## What changes

| | Before | After |
| --- | --- | --- |
| Stream | `RAW` on `telemetry.raw.>` (written by the parser) | `INGEST` on `ingest.>` (every input as received; parser reads it with a durable consumer) |
| `parser` | sub `ingest.>` (core) | sub `_INBOX.>` only; pub adds `$JS.ACK.INGEST.>`, `svc.parser.>` |
| `dispatcher`, `outputs`, `api` | — | pub adds `svc.<user>.>` (heartbeats) |
| `adapters` | did not exist | new: pub `ingest.>`, `svc.adapters.>`; sub `_INBOX.>` |
| Device role (scoped key) | pub `ingest.{org}.{device}` | unchanged — the stream stores the device's plain publishes |

Verified on the local 3-node copy: `test/test_grants.py` 45/45 (6 new checks for INGEST
and `adapters`).

## Steps (on ${ADMIN_HOST}, in `k8s/_storage/nats`)

```bash
n() { nsc --config-dir .nsc/config --data-dir .nsc/stores --keystore-dir .nsc/keys "$@"; }
APP_SK=$(n describe account APP --json | jq -r '.nats.signing_keys[] | select(type=="string")')

# 1. Permissions
n edit user --account APP --name parser --rm 'ingest.>' \
  --allow-pub '$JS.ACK.INGEST.>,svc.parser.>'
n edit user --account APP --name dispatcher --allow-pub 'svc.dispatcher.>'
n edit user --account APP --name outputs    --allow-pub 'svc.outputs.>'
n edit user --account APP --name api        --allow-pub 'svc.api.>'
n add user  --account APP --name adapters -K "$APP_SK" \
  --allow-sub '_INBOX.>' --allow-pub 'ingest.>,svc.adapters.>'
n describe user --account APP --name parser        # check: no ingest.> sub; new pubs present

# 2. New creds files (a user JWT changed, so its creds file changed)
for u in parser dispatcher outputs api adapters; do
  n generate creds --account APP --name "$u" > "out/$u.creds"
done
# Re-create the Kubernetes Secrets for the services in the namespaces where they run, e.g.:
#   kubectl -n zc8 create secret generic nats-parser-creds --from-file=nats.creds=out/parser.creds \
#     --dry-run=client -o yaml | kubectl apply -f -

# 3. Stream swap (RAW is empty: nothing uses it yet)
kubectl -n nats exec deploy/nats-box -- nats stream info RAW -j | jq '.state.messages'   # 0
kubectl -n nats exec deploy/nats-box -- nats stream rm RAW -f
kubectl -n nats exec -i deploy/nats-box -- sh -s < 03-streams.sh                           # creates INGEST, skips the rest
kubectl -n nats exec deploy/nats-box -- nats stream ls                                     # COMMANDS DATA INGEST SVC

# 4. Key backup picks up the change by itself at 00:00 (offsite-backup.sh); or now:
tar czf - .nsc out | age -r age13566dplgp8pmnjt252klw7g47r5xtd6uf07xt7nak3wjlxlx8gksem8an3 \
  > backups/zc8-nsc-$(date +%F).tar.gz.age
```

No `nsc push` is needed: users aren't stored on the server, and the account JWT doesn't
change. No NATS restart, no Helm change.

## Rollback

`nats stream rm INGEST -f`, recreate RAW from the previous `03-streams.sh` (Git history),
restore the previous `.nsc` from `backups/` (age) and regenerate the creds.
