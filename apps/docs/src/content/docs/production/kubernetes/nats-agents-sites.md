---
title: "NATS: agents and sites (Dec 2026)"
description: "The cluster NATS changes for TV agents (D71, D74) and managed sites (D84): the api user's permissions, its new creds, and the settings sites need."
---

**Apply together with the zc8 release that brings TV agents on NATS and Sites** (apps/api and nats-auth
images from that release). Before it, nothing in the cluster uses these subjects; after it, apps/api
can't hear TV agents or sites until this is done.

## What changes

| | Before | After |
| --- | --- | --- |
| `api` publishes | `commands.>`, KV, `svc.api.>`, `api.>`, `dji.cmd.>`, `ocpp.cmd.>` | adds `ingest.>` (D71 camera readings), `zcmd.>`, `zctv.*.config` (D74), `scmd.>`, `site.*.cfg` (D84) |
| `api` subscribes | `_INBOX.>`, `rt.>`, `api.>` | adds `zctv.*.hb`, `zctv.*.rd`, `zctvapi.>` (D74), `site.*.hb`, `site.*.evt`, `siteapi.>` (D84) |
| nats-auth | roles device, member, orgadmin, public, service, kiosk, lns, dji, zctv | adds role `site`: a site's zc-agent signs in with `zst1_{its public key}_{its signature of the connection nonce}` |
| Streams, accounts, the NATS servers | — | unchanged (sites relay their data into `DATA` as their org) |

The same changes run by themselves on Compose installs (`infra/docker/nats-bootstrap`, `migrate_api_d71`,
`migrate_api_d74`, `migrate_api_d84`).

## Steps (on ${ADMIN_HOST}, in `k8s/_storage/nats`)

```bash
n() { nsc --config-dir .nsc/config --data-dir .nsc/stores --keystore-dir .nsc/keys "$@"; }

# 1. Permissions of the api user (no change if they are already there)
n edit user --account APP --name api \
  --allow-pub 'ingest.>,zcmd.>,zctv.*.config,scmd.>,site.*.cfg' \
  --allow-sub 'zctv.*.hb,zctv.*.rd,zctvapi.>,site.*.hb,site.*.evt,siteapi.>'
n describe user --account APP --name api        # check: the new subjects are listed

# 2. Its creds file changed: re-create the Secret the chart mounts (zc8-nats-keys = the whole out/ folder)
n generate creds --account APP --name api > out/api.creds
kubectl -n zc8 create secret generic zc8-nats-keys --from-file=out/ \
  --dry-run=client -o yaml | kubectl apply -f -

# 3. Deploy the release: image.tag in my-values.yaml = the new version (new apps/api and nats-auth),
#    which also restarts the API with the new creds
helm diff upgrade zc8 deploy/helm/zc8 -n zc8 -f my-values.yaml
helm upgrade zc8 deploy/helm/zc8 -n zc8 -f my-values.yaml
kubectl -n zc8 rollout status deploy/zc8-api

# 4. Key backup picks up the change by itself at 00:00 (offsite-backup.sh); or now:
tar czf - .nsc out | age -r age13566dplgp8pmnjt252klw7g47r5xtd6uf07xt7nak3wjlxlx8gksem8an3 \
  > backups/zc8-nsc-$(date +%F).tar.gz.age
```

No `nsc push` is needed: users aren't stored on the server, and the account JWT doesn't change. No NATS
restart.

## Then, in zc8 (/admin › Settings › Sites)

| Setting | Value |
| --- | --- |
| `sites.natsUrl` | The NATS address sites dial from outside: `tls://${ZC8_HOST}:4222` through Kong, or `wss://${ZC8_HOST}/nats`. Empty = the players' address (`nats.displayUrl`). |
| `sites.releaseKeys` | The release public key(s) from `zc-release keygen` (the private key stays offline). Without one, every release upload is refused. |

## Check

Create a site in /admin › Sites and start its zc-agent with the one-time code. Then:

```bash
kubectl -n zc8 logs deploy/zc8-nats-auth | grep 'grant site'     # grant site site:<id>
```

The site shows online in /admin › Sites within 30 s.

## Rollback

```bash
n edit user --account APP --name api --rm 'scmd.>,site.*.cfg,site.*.hb,site.*.evt,siteapi.>'
n generate creds --account APP --name api > out/api.creds   # then the Secret again (step 2) and a rollout restart of zc8-api
```

Sites then stay offline in zc8 and keep running and storing their data locally; nothing else changes.
