---
title: "Backups and nightly jobs"
description: "The backup chain from the cluster to Garage and an encrypted off-site copy, the nightly schedule, crontab, logs and the morning check."
---

:::tip[Files for this page]
Served at `$DOCS/files/backups/` ([all files](/docs/reference/files/)). Load your [site values](/docs/production/kubernetes/site-values/) once; `zc8_fetch backups` downloads this folder with them filled in, and `kubectl apply -f` lines below already point at the served files.
:::

Overview of the stateful services on the cluster, where their backups go, and the
nightly jobs on `${ADMIN_HOST}` that copy and check them. Each service has its own runbook;
this page ties them together.

`k8s/` = `${K8S_DIR}` on
${ADMIN_HOST} (`${ADMIN_HOST_IP}`), the admin machine that also runs Garage.

## Contents

1. [Layout](#1-layout)
2. [The backup chain](#2-the-backup-chain)
3. [Nightly schedule](#3-nightly-schedule)
4. [Crontab on ${ADMIN_HOST}](#4-crontab-on-admin_host)
5. [Logs and rotation](#5-logs-and-rotation)
6. [Morning check](#6-morning-check)
7. [What is never in Git](#7-what-is-never-in-git)
8. [Installing everything from scratch](#8-installing-everything-from-scratch)

---

## 1. Layout

```
k8s/
  _storage/
    README.md            this page
    .gitignore           keys, credentials, backups, logs stay out of Git
    pg-pool/             PostgreSQL pg-main (CNPG): runbook, YAML, pg-healthcheck.sh
    nats/                NATS + JetStream: runbook, values, scripts, nats-healthcheck.sh
      .nsc/ out/           NATS keys and credentials (secret, local only)
      backups/             age-encrypted copies of .nsc + out (local only)
    offsite/             offsite-backup.sh: Garage → SharePoint, encrypted
    logs/                nightly job logs + logrotate.conf
  _monitoring/           Prometheus (kube-prometheus-stack): runbook, values
```

| Runbook | Covers |
| --- | --- |
| `pg-pool/README.md` | Ceph pool, CNPG, Barman, Garage setup, daily base backups, restore test, users and databases |
| `nats/README.md` | NATS HA, auth, TLS, Kong, streams, network policy, NATS backups, clients |
| `offsite/README.md` | rclone to SharePoint, encryption, restores when Garage or ${ADMIN_HOST} is lost |
| `../_monitoring/README.md` | Prometheus, Grafana access, alerts |

## 2. The backup chain

```
                          in the cluster                       ${ADMIN_HOST}                    off site
Postgres pg-main ── Barman: WAL continuous ──────────▶ ┐
                 ── base backup daily 20:00 ─────────▶ ├ Garage pg-backups (7 d) ─┐
NATS            ── CronJob nats-backup 23:30 ───────▶ ┘ Garage nats-backups (14 d)┼─ offsite-backup.sh 00:00 ─▶ SharePoint
NATS keys (${ADMIN_HOST}) ── when changed, age-encrypted ──▶ _storage/nats/backups ─────┘   ${OFFSITE_FOLDER} (30 d)
```

| What | Made by | First copy | Off-site copy |
| --- | --- | --- | --- |
| Postgres base backups + WAL | CNPG Barman plugin (cluster) | Garage `pg-backups`, 7 days, point-in-time recovery | `spc:pg-backups`, 30 days |
| NATS GAPS + stream configs | `nats-backup` CronJob (cluster) | Garage `nats-backups`, 14 days | `spc:nats-backups`, 30 days |
| NATS keys `.nsc` + `out` | `offsite-backup.sh` step 0 (${ADMIN_HOST}) | `nats/backups/*.age` | `spc:nsc` |

Postgres and NATS data reach Garage over the network from the cluster: Kubernetes pods
can't write to a folder on ${ADMIN_HOST}, and don't need to. Garage *is* ${ADMIN_HOST}'s disk,
which is why the off-site copy matters.

## 3. Nightly schedule

Order matters: each step uses what the previous one produced.

| Time (São Paulo) | Job | Where it is set |
| --- | --- | --- |
| continuous | Postgres WAL → Garage | CNPG (`pg-pool/pg-objectstore.yaml`) |
| 20:00 | Postgres base backup → Garage | `pg-pool/pg-scheduled-backup.yaml` (`0 0 23 * * *`, UTC) |
| 23:30 | NATS backup → Garage | `nats/06-backup.yaml` (`30 23 * * *`, local time on this cluster's nodes) |
| 00:00 | off-site copy → SharePoint (+ NATS key backup if changed) | crontab |
| 00:30 | NATS health check | crontab |
| 00:35 | Postgres health check | crontab |
| 01:00, 1st of month | log rotation | crontab |

CNPG schedules run in UTC; Kubernetes CronJobs use the controller's time zone unless
`timeZone` is set (`06-backup.yaml` sets `America/Sao_Paulo`).

## 4. Crontab on ${ADMIN_HOST}

Edit with `crontab -e` (stored in `/var/spool/cron/crontabs/${ADMIN_USER}`; never edit
that file directly). Show with `crontab -l`.

```
# --- k8s backups and checks (${ADMIN_HOST}) ---
PATH=/usr/local/bin:/usr/bin:/bin
K=${K8S_DIR}
L=${K8S_DIR}/_storage/logs

# 00:00  off-site copy Garage → SharePoint (after Postgres 20:00 and NATS 23:30)
0 0 * * * $K/_storage/offsite/offsite-backup.sh >> $L/offsite-backup.log 2>&1

# 00:30 / 00:35  health checks (${ZC8_HOST} must resolve to Kong on ${ADMIN_HOST})
30 0 * * * cd $K/_storage/nats && PUBLIC_HOST=${ZC8_HOST} ./nats-healthcheck.sh >> $L/nats-healthcheck.log 2>&1
35 0 * * * cd $K/_storage/pg-pool && ./pg-healthcheck.sh >> $L/pg-healthcheck.log 2>&1

# 01:00 on the 1st  rotate the logs above
0 1 1 * * /usr/sbin/logrotate -s $L/.logrotate.state $L/logrotate.conf
```

- `PATH`: cron starts with a minimal one; `kubectl` is in `/usr/local/bin`.
- Cron doesn't expand a variable inside another variable's definition, so `L` is
  written out in full.
- Every script exits `0` OK, `1` warnings, `2` failures. Once Alertmanager has a
  receiver (`../_monitoring/README.md`), failures can notify instead of waiting in a log.

To test a line, run its command by hand. To move the times, keep the order of §3.

## 5. Logs and rotation

All nightly logs are in `_storage/logs/`. `logrotate.conf` keeps 12 monthly, compressed
generations (`copytruncate`, so cron keeps writing to the same file).

```bash
L=${K8S_DIR}/_storage/logs
/usr/sbin/logrotate -d -s $L/.logrotate.state $L/logrotate.conf   # dry run
ls -l $L
```

Moving from `$HOME` (where the first logs and scripts were):

```bash
K=${K8S_DIR}
mkdir -p $K/_storage/logs
mv ~/*healthcheck.log ~/offsite-backup.log $K/_storage/logs/ 2>/dev/null
mv ~/pg-healthcheck.sh $K/_storage/pg-pool/ 2>/dev/null       # check its paths: grep -n 'HOME\|/home/' it
mv ~/nats-healthcheck.sh $K/_storage/nats/ 2>/dev/null
```

## 6. Morning check

```bash
L=${K8S_DIR}/_storage/logs
grep -h -E 'WARN|FAIL|done:' $L/offsite-backup.log | tail -5
grep -h -E 'WARN|FAIL' $L/nats-healthcheck.log $L/pg-healthcheck.log | tail
kubectl -n postgres get backups.postgresql.cnpg.io | tail -3          # newest: completed
kubectl -n nats get jobs | tail -3                                     # newest nats-backup: Complete
rclone size spc:                                                       # off-site total
```

## 7. What is never in Git

`_storage/.gitignore` covers it; check before every commit with
`git status --short _storage`.

| Item | Why |
| --- | --- |
| `nats/.nsc/`, `nats/out/*` (except `values-auth.yaml`) | NATS master keys and service credentials |
| `nats/backups/` | encrypted, but still the keys |
| `logs/*` (except `logrotate.conf`) | machine output |
| `~/.config/offsite-backup.env`, `~/.config/rclone/rclone.conf` | outside the repo already |
| Certificate private keys (`privkey.pem`) | shredded after use (`nats/README.md` §6.2) |

Passwords and keys that must survive the loss of ${ADMIN_HOST} live in the password manager:
the age private key, the two `spc` passwords, and the Garage `rpc_secret`.

## 8. Installing everything from scratch

The order used on this cluster, and the one to follow for a new one (on another provider,
replace Ceph with its block storage and Garage with its S3 — each runbook has a
"another instance" section):

| # | Step | Runbook |
| --- | --- | --- |
| 1 | Nodes: chrony, disk space, Rook-Ceph healthy | `pg-pool` §2, §15 |
| 2 | cert-manager | `pg-pool` §4 |
| 3 | Garage on ${ADMIN_HOST}: `pg-backups`, `nats-backups`, keys, firewall | `pg-pool` §5, `nats` §12.1 |
| 4 | Postgres: storage, CNPG + Barman, ObjectStore, cluster, daily backups, pooler, restore test | `pg-pool` §3–10 |
| 5 | Prometheus (before NATS: its PodMonitor needs the CRDs) | `../_monitoring` |
| 6 | NATS: storage, auth, secrets, TLS, Helm, Kong, streams, network policy, backup job | `nats` §3–12 |
| 7 | Off-site copy: rclone, `sp`, `spc`, read-only key, first run | `offsite` §2–3 |
| 8 | Crontab and log rotation | this page §4–5 |
| 9 | Grafana Ops organization, dashboards; Postgres PodMonitor | `../_monitoring`, `pg-pool` §18 |
| 10 | Restore tests (Postgres, NATS GAPS, NATS keys, from SharePoint) | `pg-pool` §10, `offsite` §5 |
