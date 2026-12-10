---
title: "Off-site copy (rclone)"
description: "The encrypted nightly copy from Garage to SharePoint with rclone crypt: setup, restore and checks."
---

:::tip[Files for this page]
Served at `$DOCS/files/backups/` ([all files](/docs/reference/files/)). Load your [site values](/docs/production/kubernetes/site-values/) once; `zc8_fetch backups` downloads this folder with them filled in, and `kubectl apply -f` lines below already point at the served files.
:::

Every night `offsite-backup.sh` copies the cluster's backups from Garage on `${ADMIN_HOST}`
to a SharePoint document library, encrypted by rclone, and makes an encrypted backup of
the NATS keys when they change. It exists because Garage and ${ADMIN_HOST} are one machine:
without an off-site copy, losing that disk would lose every backup at once.

`k8s/` below = `${K8S_DIR}`.

## Contents

1. [What is copied](#1-what-is-copied)
2. [One-time setup](#2-one-time-setup)
3. [Running and scheduling](#3-running-and-scheduling)
4. [Looking at the backups](#4-looking-at-the-backups)
5. [Restores](#5-restores)
6. [Secrets and who holds them](#6-secrets-and-who-holds-them)
7. [Troubleshooting](#7-troubleshooting)
8. [Another target: Cloudflare R2, Backblaze B2, AWS S3](#8-another-target-cloudflare-r2-backblaze-b2-aws-s3)

---

## 1. What is copied

```
Postgres pg-main ─Barman (cluster), WAL continuous + base 20:00──▶ Garage pg-backups   ─┐
NATS            ─CronJob nats-backup (cluster), 23:30────────────▶ Garage nats-backups ─┼─ offsite-backup.sh 00:00 ─▶ SharePoint
NATS keys       ─step 0 of this script, only when changed─────────▶ _storage/nats/backups ┘   spc:pg-backups, spc:nats-backups, spc:nsc
```

| Source | Off-site path | Kept off site | Kept at the source |
| --- | --- | --- | --- |
| Garage `pg-backups` | `spc:pg-backups` | 30 days | 7 days (`pg-backup-store` retention) |
| Garage `nats-backups` | `spc:nats-backups` | 30 days | 14 days (CronJob prunes) |
| newest `_storage/nats/backups/zc8-nsc-*.tar.gz.age` | `spc:nsc` | all (a few KB each) | all |

How the script behaves:

- **Copies, never mirrors.** A file deleted or lost in Garage stays off site. If a bucket
  is empty or unreadable, the run fails instead of touching SharePoint.
- **Prunes by age** only what is older than 30 days off site (`KEEP_DAYS`).
- **NATS keys:** hashes `.nsc` + `out`; if anything changed since the last run, writes a new
  `zc8-nsc-<date>-<time>.tar.gz.age` encrypted with the age **public** key (no secret on
  disk for this). Refuses files under 1 KB (an empty archive).
- **Exit code** like the health checks: `0` OK, `1` warning, `2` failure. One run at a time
  (lock file).

## 2. One-time setup

All on ${ADMIN_HOST}.

### 2.1 rclone

Install the current release (the distro package is too old for SharePoint):

```bash
curl https://rclone.org/install.sh | sudo bash
rclone version                      # >= 1.68
```

### 2.2 SharePoint connection (`sp`)

${ADMIN_HOST} has no browser, so the Microsoft sign-in happens in your laptop's browser
through an SSH tunnel:

```bash
# ${ADMIN_HOST}: start the sign-in; it prints a link http://127.0.0.1:53682/auth?state=… and waits
rclone authorize "onedrive"
```

```bash
# laptop, second terminal: forward the port, keep it open
ssh -L 53682:127.0.0.1:53682 ${ADMIN_USER}@${ADMIN_HOST_IP}
```

Open the printed link on the laptop (a private window to choose another account), sign
in with the institution's Microsoft 365 account, accept. ${ADMIN_HOST} prints a token block
`{"access_token":…}`: copy it (it is a credential — don't paste it anywhere else), close
the tunnel, then:

```bash
rclone config
```

| rclone asks | Answer |
| --- | --- |
| `e/n/d/r/c/s/q>` | `n`, name `sp`, storage `onedrive` |
| client_id, client_secret | Enter (empty) |
| region | `global` |
| Edit advanced config? | `n` |
| Use web browser to automatically authenticate? | `n`, then paste the token block |
| Type of connection | "Sharepoint site URL" |
| URL | the Team's site, from Teams → Files → Open in SharePoint, e.g. `https://<org>.sharepoint.com/sites/<team>` |
| Drive | the document library (usually `Documents`) |
| Keep this remote? | `y`, then `q` |

```bash
rclone mkdir sp:${OFFSITE_FOLDER}
rclone lsd sp:
```

"Need admin approval" at sign-in means the institution's IT blocks rclone's app for Microsoft 365:
ask IT, or use another target (§8).

### 2.3 Encryption layer (`spc`)

```bash
rclone config
```

| rclone asks | Answer |
| --- | --- |
| `e/n/d/r/c/s/q>` | `n`, name `spc`, storage `crypt` |
| remote | `sp:${OFFSITE_FOLDER}` |
| filename_encryption | `off` (readable names, `.bin` added; contents still encrypted) |
| directory_name_encryption | `false` |
| password | `g`, 128 bits — **save it in the password manager** |
| password2 (salt) | `g`, 128 bits — **save it too** |
| Edit advanced config? | `n` (or Enter on every question: all defaults; `no_data_encryption` must stay `false`) |
| Keep this remote? | `y`, then `q` |

```bash
rclone config show spc
#   type = crypt, remote = sp:${OFFSITE_FOLDER}, filename_encryption = off,
#   directory_name_encryption = false, password/password2 = *** ENCRYPTED ***
echo test > /tmp/spc-test.txt && rclone copy /tmp/spc-test.txt spc: && rclone ls spc: && rclone ls sp:${OFFSITE_FOLDER}
rclone delete spc: && rm /tmp/spc-test.txt
```

`spc:` shows `spc-test.txt`, `sp:` shows `spc-test.txt.bin`. Downloading a `.bin` from
Teams gives scrambled bytes: restore only through `spc:`.

**Why names are readable:** the first setup used `filename_encryption = standard` with
`base32768`, which shows every name in Teams as CJK-looking characters. Readable names
were preferred; they reveal only file and folder names (Postgres WAL, NATS stream names,
dates), never contents. To switch an existing copy: `rclone delete
sp:${OFFSITE_FOLDER} --rmdirs --onedrive-hard-delete`, `rclone config update spc
filename_encryption off directory_name_encryption false`, run the script again.

### 2.4 Read-only Garage key

```bash
alias garage="docker exec -ti garage /garage"
garage key create offsite-reader                       # note Key ID and Secret key
garage bucket allow --read pg-backups   --key offsite-reader
garage bucket allow --read nats-backups --key offsite-reader
```

```bash
mkdir -p ~/.config && umask 077
cat > ~/.config/offsite-backup.env <<'EOF'
GARAGE_ACCESS_KEY_ID=GK...
GARAGE_SECRET_ACCESS_KEY=...
EOF
chmod 600 ~/.config/offsite-backup.env                 # edit the two values in the file, not in a chat
```

### 2.5 age (for the NATS key backups)

```bash
sudo apt install -y age
```

The public key used (`age13566dplgp8…`) is set in the script (`AGE_RECIPIENT`); its
private key lives only in the password manager (`../nats/README.md` §12.3).

## 3. Running and scheduling

```bash
cd k8s/_storage/offsite
DRY_RUN=1 ./offsite-backup.sh; echo "exit=$?"         # shows what would happen, changes nothing
./offsite-backup.sh; echo "exit=$?"
```

A good run:

```
… start (dest spc:, keep 30d)
… OK    nsc keys unchanged since last backup
… OK    pg-backups: 412 objects in Garage, off-site copy up to date
… OK    nats-backups: 27 objects in Garage, off-site copy up to date
… OK    nsc: zc8-nsc-2026-11-06.tar.gz.age (4d old)
… done: OK
```

Scheduled from ${ADMIN_HOST}'s crontab at 00:00 (full crontab in `../README.md`):

```
0 0 * * * $K/_storage/offsite/offsite-backup.sh >> $L/offsite-backup.log 2>&1
```

Settings (environment variables, all with defaults): `ENV_FILE`, `GARAGE_ENDPOINT`
(`http://${ADMIN_HOST_IP}:3900`), `DEST` (`spc:`), `KEEP_DAYS` (30), `K8S_DIR`, `NATS_DIR`,
`NSC_GLOB`, `NSC_MAX_AGE_DAYS` (90: warns if the newest key backup is older), `AGE_RECIPIENT`,
`DRY_RUN`.

## 4. Looking at the backups

```bash
rclone tree spc: --level 3                 # SharePoint, real names, decrypted view
rclone ls spc:nats-backups | tail
rclone size spc:                           # total off site
tail -30 k8s/_storage/logs/offsite-backup.log
```

Garage on ${ADMIN_HOST} (same read-only key as the script):

```bash
set -a; . ~/.config/offsite-backup.env; set +a
export RCLONE_CONFIG_GARAGE_TYPE=s3 RCLONE_CONFIG_GARAGE_PROVIDER=Other \
  RCLONE_CONFIG_GARAGE_ENDPOINT=http://${ADMIN_HOST_IP}:3900 RCLONE_CONFIG_GARAGE_REGION=us-east-1 \
  RCLONE_CONFIG_GARAGE_FORCE_PATH_STYLE=true \
  RCLONE_CONFIG_GARAGE_ACCESS_KEY_ID=$GARAGE_ACCESS_KEY_ID RCLONE_CONFIG_GARAGE_SECRET_ACCESS_KEY=$GARAGE_SECRET_ACCESS_KEY
rclone lsd garage:nats-backups/cluster
rclone size garage:pg-backups; rclone size garage:nats-backups
```

In Teams, the library shows `pg-backups`, `nats-backups`, `nsc` with `.bin` files. Look,
don't touch: renaming or editing a file there makes it unreadable to rclone.

SharePoint quota: Teams → Files → Open in SharePoint → ⚙ → Site information. Deletions use
`--onedrive-hard-delete`, so they don't pile up in the recycle bin.

## 5. Restores

Normally restores come from Garage (Postgres runbook §10, NATS runbook §12.2). SharePoint is
for when Garage or ${ADMIN_HOST} is gone.

**Postgres, Garage lost:** bring Garage back (new disk or machine, Postgres runbook §5),
recreate the bucket and keys, then copy the backups back and restore as usual:

```bash
rclone copy spc:pg-backups garage-rw:pg-backups -P      # garage-rw = a remote with a read-write key
# then the restore cluster of the Postgres runbook §10
```

**NATS GAPS:** `rclone copy spc:nats-backups/cluster/<timestamp>/KV_GAPS ./KV_GAPS`, then
`nats stream restore ./KV_GAPS` (NATS runbook §12.2).

**NATS keys:**

```bash
rclone copy spc:nsc ./restore-nsc                         # decrypted by rclone (.age remains)
age -d -i key.txt ./restore-nsc/zc8-nsc-<newest>.tar.gz.age | tar xzf -   # private age key from the password manager
shred -u key.txt
```

**${ADMIN_HOST} lost entirely:** on a new admin machine, install rclone and recreate `sp`
(§2.2) and `spc` (§2.3) with the **same two passwords** from the password manager — rclone
can then read everything. Restore the NATS keys first (they recreate access to NATS),
then Garage and Postgres.

Test a restore from `spc:` every three months, together with the Postgres restore test.

## 6. Secrets and who holds them

| Secret | Where | Without it |
| --- | --- | --- |
| `spc` password + salt | password manager (and ${ADMIN_HOST}'s `~/.config/rclone/rclone.conf`, obscured) | the off-site copy can never be read |
| age private key | password manager only | the NATS key backups can't be opened |
| SharePoint token | `rclone.conf` on ${ADMIN_HOST}, renewed by rclone on each run | sign in again (§2.2) |
| Garage `offsite-reader` key | `~/.config/offsite-backup.env` (600) | script can't read Garage; recreate the key |

The token belongs to the account that signed in: if that account is disabled or its
password changes, runs fail until §2.2 is repeated (`rclone config reconnect sp:` needs a
browser, so use the tunnel). A dedicated service account from IT avoids that.

## 7. Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| `zsh: no matches found: zc8-nsc-*.tar.gz.age` | run from a folder without the file | `cd` to the right folder; the script uses full paths |
| `rclone: command not found` (cron or shell) | rclone not installed, or not in cron's `PATH` | §2.1; crontab sets `PATH=/usr/local/bin:/usr/bin:/bin` |
| `xdg-open: executable file not found` at `rclone authorize` | no browser on ${ADMIN_HOST} | SSH tunnel (§2.2) |
| `bind: Address already in use` on the tunnel | an old tunnel still open on the laptop | close it and retry |
| Folder names look Chinese in Teams | `filename_encryption = standard` + `base32768` | switch to `off` (§2.3) |
| `FAIL pg-backups: empty or unreadable in Garage` | Garage down, wrong key, or bucket really empty | `docker ps`, `garage bucket info pg-backups`; the off-site copy is untouched |
| `FAIL nsc: … under 1 KB` | an empty archive in `backups/` | delete it, rerun (`../nats/README.md` §12.3) |
| `WARN nsc backup is N days old` | no key change for 90 days | normal; lower `NSC_MAX_AGE_DAYS` or ignore |
| `FAIL another run is still active` | previous run still uploading | let it finish; check the log |
| Token / `invalid_grant` errors | Microsoft sign-in expired or revoked | redo §2.2 (keep the same `sp` name) |

## 8. Another target: Cloudflare R2, Backblaze B2, AWS S3

Only the base remote changes; `spc` and the script stay the same:

```bash
rclone config        # n → name "sp" → s3 → provider Cloudflare | Other (B2) | AWS → keys, endpoint
rclone config update spc remote sp:<bucket>/${OFFSITE_FOLDER}
```

`--onedrive-hard-delete` is ignored on non-OneDrive remotes. On cloud object storage,
turning on versioning or object lock for the bucket protects the copy even from a
compromised ${ADMIN_HOST}.
