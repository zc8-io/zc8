---
title: Releases and agent updates
description: How a zc8 release is built on GitHub, signed offline and rolled out to sites and native agents (D84, D97).
---

A zc8 release is **one version for everything**: every container image, pinned by digest, and every native agent's
binary, pinned by SHA-256, in one manifest signed with an offline Ed25519 key. Sites (the zc-agent) and native
agents (the kiosk player) run a release only after checking that signature with the keys **they** carry, so the
platform, its database or GitHub alone can never make them run anything unsigned.

| Who | Does |
| --- | --- |
| GitHub Actions (`.github/workflows/release.yaml`) | builds the images and agent binaries for a tag, publishes them, writes the **unsigned** manifest |
| The release manager | keeps the release key offline, signs the manifest, publishes the GitHub Release, uploads the signed release to the platform |
| The platform | offers the release to sites (approve-first, canaries, maintenance window) and to agents (**Kiosk › Update agent**) |

## Once: the release key

On an offline machine (or a hardware token), with `tools/zc-release`:

```sh
zc-release keygen -out release.key        # prints the PUBLIC key; release.key never leaves this machine
```

Put the public key in three places:

- the platform setting **`sites.releaseKeys`** (/admin › Settings): which signatures the platform accepts;
- each site's **`ZC_RELEASE_KEYS`** (its `.env`): which signatures its zc-agent accepts;
- the repository variable **`ZC_RELEASE_KEYS`** (GitHub › Settings › Variables): built into the native agents.

Keep a second key in a different place. To replace keys later, sign a key list with a key the agents already trust
(`zc-release rotate -key release.key -new "<pub>,<pub>" -out keys.json`).

## Each release

1. **Version.** Set `VERSION` (semver: `1.4.0`, or `1.4.0-beta.1` for the beta channel), merge to `main`, tag it:

   ```sh
   git tag v1.4.0 && git push origin v1.4.0
   ```

2. **Build (GitHub).** The `release` workflow pushes every image to `ghcr.io/<owner>/<name>:1.4.0` (amd64 and arm64),
   builds the agent binaries, and creates a **draft** GitHub Release with the binaries and `manifest.json`: images by
   digest, binaries by their asset URL and SHA-256. A `-beta` tag makes a beta release.

3. **Check.** Read `manifest.json`. Set `"migrations": false` only when the release has no database migration
   (sites then skip the pre-update backup). `protocol` is the site protocol range (`SITE_PROTOCOL` in
   `apps/api/src/sites/releases.ts`): raise it with that constant.

4. **Sign (offline).**

   ```sh
   zc-release sign   -key release.key -in manifest.json -out release.json
   zc-release verify -keys "<public key>" -in release.json
   ```

5. **Publish.** Attach `release.json` to the draft GitHub Release and publish it. The binaries' URLs work only once
   the release is published.

6. **Offer it.** Upload `release.json` in **/admin › Sites › Releases**. The platform checks it against
   `sites.releaseKeys`.
   - **Sites** take it as configured: approval first, the canary sites, then each site's maintenance window. Each
     zc-agent checks the signature itself, backs up, updates and rolls back by itself if the site doesn't come up
     healthy.
   - **Kiosk players** (`kiozc-agent`): **Kiosk › Update agent** on a player, or every 6 hours on players with
     `auto_update=true`. The player downloads through the platform (`/api/agents/download/...`; the platform checks
     the file against the signed SHA-256 first), checks it again, keeps the previous binary and restarts. A version
     that doesn't reach the platform within three starts is put back.

7. **Withdraw** a bad release in /admin › Sites › Releases: it stops being offered (sites already on it stay until a
   newer one).

## First install of a native agent

New players install from the platform, which serves the newest stable release:

```sh
curl -fsSL ${PUBLIC_URL}/api/install/kiozc-agent.sh | sh              # Linux, macOS (as the desktop user)
irm ${PUBLIC_URL}/api/install/kiozc-agent.ps1 | iex                  # Windows PowerShell
```

The script picks the build for the computer, checks its SHA-256 and runs `kiozc-agent install --api ${PUBLIC_URL}`.
From then on the agent updates itself.

## Without GitHub

Everything the workflow does runs by hand too: `REGISTRY=<registry> VERSION=1.4.0 docker buildx bake -f
docker-bake.hcl --push release`, `ZC_RELEASE_KEYS=<pub> ./tools/kiozc-agent/build.sh 1.4.0`, then write the
manifest (images from `docker buildx imagetools inspect`, binaries from `tools/kiozc-agent/dist/binaries-1.4.0.json`).
Binaries can live on any web server: give their absolute URLs in the manifest, or relative ones plus the platform
setting `agents.releaseBaseUrl`.
