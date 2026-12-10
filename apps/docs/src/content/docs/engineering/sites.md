---
title: "Sites, fleet and updates"
description: How the zc8 SaaS manages local zc8 installs (sites) and every agent — enrollment, NATS links, security, monitoring, signed automatic updates, version compatibility, and links between platforms (D84).
---

**Status: D84 built (2026-12-07).** Section 11 lists what is built and where it differs from the design below.

It describes how the zc8 SaaS manages local zc8
installs and every agent: what runs where, how they talk, how it is secured, how it is seen, and how software
reaches all of it safely.

## 1. The words

| Term | What it is | Example |
| --- | --- | --- |
| **Platform** | A whole zc8 install with its own API, NATS and databases. | The SaaS; a plant's own install |
| **Site** | A platform managed by another one, usually a local install (`deploy/node` on a VM or Pi) that must keep working offline. | A test-bench plant, a racing team's trackside VM, a WebLab lab |
| **Agent** | Our software on a host the organization controls, connecting out and doing work. It has a token or key, a heartbeat, a version, logs, commands and updates. | `zctv-agent`, `kiozc-agent`, `pc-agent`, `influxzc-agent`, the site agent **`zc-agent`** |
| **Device** | Something that produces data about the world. It lives in Devices. | A sensor, a camera, a charger |

## 2. Every site has an agent

Yes. Each site runs the **site agent, `zc-agent`**. It is the site's supervisor and its only link to the SaaS. The
generic name is deliberate: it sits at the root of the site, and the other agents are its specialists (`zctv-agent`,
`kiozc-agent`, `influxzc-agent`).

- **What it does:**

  - **Enrollment:** once, with a one-time code from the SaaS.
  - **Heartbeat** with the site's vital signs: component versions, CPU, memory and disk, InfluxDB size, the data backlog not yet forwarded, backups, and its own SRE summary.
  - **Applying updates** to every component of the site (its containers and its agents) and **rolling back** if the site doesn't come up healthy.
  - **Carrying commands** from the SaaS (resync, restart, collect logs, run a backup) and reporting back.

The site's own agents (its kiosk players, TV agents and lab PCs) connect to the **site's** NATS, not to the SaaS.
The SaaS sees them **through the site**, so in the Agents list each one appears "via site X". This keeps the fleet
hierarchical: SaaS → sites → their agents → their devices.

## 3. NATS between platforms, not gRPC

| Need | NATS (chosen) | gRPC |
| --- | --- | --- |
| **Outbound-only from a site behind NAT** | **Leaf node:** the site dials out over TLS, no open port | A long-lived stream per service, plus custom reconnect logic |
| **Offline-first data** | **JetStream sourcing:** the SaaS sources the site's DATA stream; while offline the data stays at the site, then flows in order with no gaps, deduplicated by `Nats-Msg-Id` | Needs its own queue, acks and replay |
| **Commands and replies** | Request/reply, already used for every agent command | Possible, but a second mechanism |
| **Permissions** | The subject permissions and auth callout zc8 already has | A new authorization layer |
| **Large files** (images, backups, Parquet archives) | Not for these | Not ideal either: **HTTPS** to object storage with short-lived pre-signed URLs, and images from the container registry by digest |

So: **NATS for messages, data and commands; HTTPS for files.** No new protocol to secure and operate.

## 4. Security: a JWT alone is not enough

A bearer token can be copied. Each link uses a key that never leaves its host, short-lived credentials, narrow
permissions, and verified software.

1. **Enrollment:** an admin creates the site in the SaaS and gets a one-time code (short TTL, single use).
2. **The key stays local:** the site agent creates its own Ed25519 key pair (a NATS NKey) and sends only the public key with the code.
3. **Credentials:** the SaaS issues a **NATS user JWT** for that public key, signed by the SaaS account's signing key.
   - It is **scoped**: publish only to the site's own subjects, subscribe only to its own commands and configuration.
   - It **expires** (e.g. 30 days) and is renewed over the link before then.
   - The NATS server checks, on every connection, that the client signs a challenge with the private key. A stolen JWT without the key is useless.
4. **Transport:** the leaf node connection uses TLS. The site verifies the SaaS certificate (pinned CA), and the SaaS verifies the site through its NKey signature.
5. **Revocation:** disabling a site in the UI revokes its JWT and disconnects it at once.
6. **Data:** every message carries its site; a site can't publish as another site or read another site's data.
7. **Software:** updates are signed (section 6). A site or agent runs nothing that isn't signed by the release key.
8. **Audit:** every command, configuration change and update is recorded: who, when, what, result.

Agents inside a site keep today's tokens (`zk1_`, `ztv1_`, `zpc1_`) against the **site's** NATS. The same
key-based scheme can replace those tokens later, with no change in how the SaaS sees them.

## 5. Seeing everything: fleet, stats and SRE

**Platform console › Sites**, and **Administration › Sites** for organizations on the Enterprise plan, which own and
manage their own sites (plan feature `sites`). Everyone else's sites are created and managed by platform admins.

| View | What it shows |
| --- | --- |
| **List** | Online or offline, last contact, version per component (and drift from the assigned version), data backlog waiting to be forwarded, disk, alerts |
| **A site's page** | Its own SRE (the site runs its checks locally and sends a summary; details on request), its agents and devices, its InfluxDB databases and storage routes, backups, update history, logs on request |
| **Fleet-wide** | Versions across all sites and agents, update rollouts in progress, sites needing attention |

Alerts get modes for `site_offline`, `site_backlog` (data not forwarded for too long), `site_version_drift` and
`site_disk`. The existing SRE page gains a **Sites** group, and the Agents list includes agents seen through sites.

## 6. Updates: automatic, signed, staged, reversible

1. **Release manifest:** each release is published as a manifest listing:
   - the version;
   - every component's **image digest** per architecture;
   - every agent binary with its SHA-256;
   - the **protocol range** it speaks;
   - whether it carries database migrations.

   The manifest is **signed** with an offline release key (Ed25519; images are also signed with cosign). Sites and agents carry the public key, which can be rotated through a signed key-rotation manifest.
2. **Desired version:** the SaaS assigns each site and each agent a version, the same way it assigns configuration. Sites converge to it.
3. **Policy per organization or site:**
   - a channel (stable or beta);
   - **approve-first by default:** an admin approves a release, and it is applied in the site's next maintenance window
     (automatic in the window is an opt-in per site);
   - a maintenance window (required for every site);
   - a pinned version;
   - and fleet-wide **staged rollout**: a few canary sites first, then the rest, stopping automatically if canaries fail.
4. **Applying on a site** (the site agent):
   1. verify the signature;
   2. pull the images by digest;
   3. pre-flight checks (disk, compatibility);
   4. **backup**;
   5. apply (containers + migrations);
   6. health checks;
   7. report.

   If health fails, it **rolls back** automatically to the previous digests. Migrations are **expand/contract** (add first, remove in a later release), so going back never needs a database restore.
5. **Agents** (TV, kiosk, PC, InfluxDB) use one shared updater (a Go package): signature check, download, verify, keep, restart, keep the previous version for rollback. That generalizes what the TV agent's remote update does today (D77) and adds the signature.

## 7. Future-proof across versions

- **Every message says its version.** Envelopes carry `v`; subjects get a version only on a breaking change (e.g. `site.v2.…`).
- **Capabilities are announced.** Heartbeats list what the sender supports, as the TV agent already does (`platform`, `mediamtxLog`); the SaaS only asks for what a site or agent says it can do.
- **Additive by default.** New fields are optional, unknown fields are ignored, and enums accept unknown values as "other".
- **Support window N−2.** The SaaS serves the current and the two previous minor protocol versions. An older site enters **update-needed mode**: it keeps running locally, keeps buffering data, and accepts only updates.
- **Versioned desired state.** Configuration documents carry a schema version, and a site upgrades a document it doesn't understand by asking for the old form.

## 8. Linking platforms to each other

Yes, as **peers**, using the same mechanism with a different scope:

| Link | What it allows |
| --- | --- |
| **SaaS → site** | Full management: configuration, commands, updates, data. Section 2. |
| **Platform ↔ platform (peers)** | Two independent installs, for example another organization's own zc8, share chosen data: public devices or groups (the D1 cross-org rules), plus optional delegated management of named sites. Neither manages the other's fleet unless delegated. |
| **Main ↔ main** | Two SaaS installs for redundancy or regions: the same peer link, with data mirrored per organization. |

## 9. Build order

1. **Sites:** the site record, enrollment (one-time code → NKey → scoped JWT), the site agent's heartbeat, and the Sites list.
2. **Data link:** leaf node plus JetStream sourcing of the site's DATA stream, with backlog shown, compared against the site's local data.
3. **Configuration and commands down:** devices and apps assigned to a site; commands queued while offline.
4. **Signed updates:** release manifest plus signing; the shared updater for agents; the site agent applying updates with rollback; staged rollout.
5. **Site SRE and alerts;** the site's InfluxDB as a storage home (D79), read through its agent.
6. **Peer links between platforms.**

## 10. Decided (2026-12-07)

1. **Name:** the site agent is **`zc-agent`**.
2. **Who owns sites:** platform admins, plus organization owners and admins on the **Enterprise** plan for their own sites.
3. **Update default:** **approve-first, applied in a maintenance window.** Automatic in the window is opt-in per site;
   an urgent security release still needs the approval, then may be applied outside the window.

## 11. What is built

| Piece | Where |
| --- | --- |
| Sites, enrollment, policy, updates, commands, events | Schema `sites` (`apps/api/src/db/sites/schema.ts`); routes `apps/api/src/routes/sites.ts` (`/api/platform/sites`, `/api/orgs/:org/sites` on plans with `sites`, `/api/sites/enroll`, `/api/sites/boot`) |
| The NATS side | `apps/api/src/sites/agent.ts`: heartbeats, update events, desired state, command delivery; leader jobs for offline sites, auto-approval and releasing updates in the window after the canaries |
| Site sign-in | `services/nats-auth`, role `site` |
| The site agent | `services/zc-agent` (image `zc-agent`; `deploy/node` profile `site`) |
| Signed releases | `packages/go-update` (sign, verify, key rotation, checked downloads with rollback); `tools/zc-release` (`keygen`, `sign`, `verify`, `rotate`) |
| Screens | Platform console › Sites (with Releases), Administration › Sites (Enterprise); SRE › Sites |
| Devices and apps at a site (step 3) | `sites.site_devices`, `sites.sites.apps`; `src/sites/config.ts` builds the site's configuration; on the site, `POST /api/site/apply` (`src/routes/site-local.ts`, token `sites.localToken` = `ZC_LOCAL_TOKEN`) applies it |
| Alerts (step 5) | Alerts › mode "Site problem" (`alerts.rules.site_id`, `site_check`): offline, data waiting, disk full, update failed, behind the latest release |
| Peer platforms (step 6) | A site record of kind `peer` with a `share` (public data, named devices or everything); its zc-agent relays only that |
| Kubernetes | Runbook [NATS: agents and sites](/docs/production/kubernetes/nats-agents-sites/) |

**Where it differs from the design above:**

- **Sign-in (section 4):** the zc-agent connects with the zero-permission sentinel like the other agents, and its
  token is `zst1_{public NKey}_{signature of this connection's nonce}`. The private key still never leaves the
  site, and a captured token can't be reused on another connection (each connection has its own nonce).
  nats-auth finds the site by its public key. Revocation: a disabled site can't sign in again at once; an open
  connection ends within 10 minutes (its JWT lifetime).
- **Data link (section 3):** instead of a leaf node with JetStream sourcing, the zc-agent relays the site's DATA
  stream: a durable consumer `zc-agent-uplink` at the site, each record acked there only after the SaaS's
  JetStream acked it, `Nats-Msg-Id` kept for deduplication. Resends are exact (D95): records go out strictly in
  stream order (a failed one is retried in place; after a restart the consumer is recreated from its ack floor),
  each carries `Zc8-Site-Stream`/`Zc8-Site-Seq`, and one that may already be at the SaaS (redelivered, or its ack
  was lost) asks for that device's last relayed record by direct get and is skipped when it is there. The SaaS's
  30 s duplicate window alone let a resend after a longer outage in twice. The org token and the record's `org` become the site's
  SaaS org; nats-auth only lets a site publish `data.{its org}.>` (and direct-get those subjects). No change to the SaaS NATS servers or streams.
  **Retention at a site (D95):** DATA 7 days (the automatic catch-up window; size its bytes for it), InfluxDB 30
  days for every class (local dashboards offline, and the copy for longer outages: `lake backfill` from it), no lake.
  Streaming, not file uploads: the SaaS's InfluxDB and lake take relayed records like local ones.
  Devices keep their ids, so the SaaS knows a site's device once step 3 assigns it there.
- **Update delivery:** queued commands and released updates are sent by the API replica that receives the site's
  heartbeat (it always has NATS), not only by the job leader.
- **Health:** the site's SRE summary is its containers' state and health checks for now.

**Applying a release on a site:** verify (the site's own keys) → preflight (Docker, free disk, a backup command
when the release migrates) → pull by digest → backup (`ZC_BACKUP_CMD`) → write `zc-release.yaml` (the previous one
kept) and `docker compose up -d` → health (running and healthy within `ZC_HEALTH_TIMEOUT`) → done, or put the
previous override back and report `rolled_back`. The agent replaces itself last, from a helper container.

**Devices and apps at a site (step 3):** the site's own zc8 gets the org, the chosen apps and devices with
the **same ids** as the platform (catalog rows matched by code; device logins as SHA-256 hashes). The relayed
data then needs no translation. A device taken off a site is disabled there (`allow = false`), never deleted.
Teams, assets and users stay local. A device is at one site at most.

**Peer platforms (step 6):** another zc8 platform enrolls like a site, as kind `peer`. It takes no releases,
configuration or commands from here (only status and resync), and its zc-agent relays only what the peer
shares: public data (`data.*.*.p.>`), named devices, or everything. Until its agent hears what to share, it
relays nothing. Main ↔ main mirroring is two peer links, one on each platform. Delegated management of a
peer's sites is not built: a platform manages its own sites.
