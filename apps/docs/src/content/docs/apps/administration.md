---
title: Administration and operations
description: SRE, the organization's Administration (members, teams, apps, integrations and more) and the platform console.
---

## SRE

`/{org}/sre` (owners/admins). One page that says what is **up, down, failing or waiting**, computed from what
zc8 already records:
- network servers: API sync, MQTT logins, whether uplinks arrive;
- LoRaWAN gateways;
- output services;
- TV agents;
- Kiosk players;
- aircraft;
- pending commands;
- devices that went silent.

Platform admins also see the platform's services (from Prometheus). Each line links to where it's fixed.

## The organization's Administration

`/{org}/admin`, for owners and admins.

| Tab | What it does |
| --- | --- |
| **Members** | Members and invitations. An invitation needs a verified e-mail. |
| **Teams** | Teams, their members (lead or member) and their **grants** on apps (role + scope). |
| **Apps** | Installed apps (from the plan) and app settings, such as "open to the whole organization". |
| **Integrations** | External systems zc8 talks to (below). |
| **Agents** | Our software on the organization's hosts: TV agents, kiosk players, lab PCs (below). |
| **Sites** | Enterprise plan: the organization's own zc8 installs and peer platforms (below). |
| **Domains** | The organization's own domain (white label). |
| **Developers** | Build on the organization's data (D90): **publishable keys** for browser apps (read-only, chosen devices and origins), **secret keys** for servers (scopes read, stream, commands, lake, video), the app template download (or `pnpm create zc8-app`) and copy-paste examples (curl, Python + DuckDB, OpenCV on RTSP, the SDK). |
| **Public site** | The text and links of the organization's and teams' home pages. |
| **Sign-in & keys** | Password on/off, SSO (OIDC/SAML), auto-join by e-mail domain. |
| **Plan** | Plan, usage and limits; **pay as you go** (D91): this month's data scanned, downloads and video minutes against the plan, and how much the organization allows spending beyond it (alerts at 80 % and 100 %). |

### Integrations

The external systems zc8 talks to (D83). Each group is independent, has its own **Add**, and is an accordion item
that still says what is inside when closed (counts, what's online or failing). The open/closed state is remembered
in your browser.

| Group | What it holds |
| --- | --- |
| **Network servers** | **Connect ChirpStack / Connect ThingPark**, then the **LoRaWAN servers**, one item each (name, kind, devices, last sync or error). Open: sync, probe (ThingPark), API key, MQTT events, ThingPark's NATS MQTT login, ChirpStack certificates, and the mirror. |
| **Data storage** | **InfluxDB 3** servers (test, databases with class, role and retention, the one-click `{class}` + `audit_{class}` pair, delete with the name typed); **where data lives** (classes × organization/teams, D79); and the **InfluxDB services** that write and read, each linked to a server › database. A write service has its own **What to send**. |
| **Forwarding** | **Webhooks** (signed JSON batches) and **MQTT out**: configure, active, rotate its NATS identity, delete, and **What to send**: the organization, a team, a device group or a device (also other organizations' public data), optionally only some sensor types. |
| **Data exports** | A daily **Parquet** file of the organization's readings in its own S3-compatible bucket (AWS S3, Google Cloud Storage, MinIO, Ceph): `{prefix}/date=YYYY-MM-DD/readings.parquet`, for BigQuery, Snowflake, Databricks or DuckDB (D91). Pause, resume, delete; the secret key is never shown again. |
| **OpenProject** | **The OpenProject connection** (URL + API token). zc8 mirrors projects and work packages every 5 minutes; tasks are created in OpenProject, never in zc8. |

There are no separate "integration profiles" anymore: each service carries its own *what to send*. Service types
nothing ever ran (MQTT/HTTP/gRPC inputs, gRPC push, ClickHouse) are gone; an input comes back as its own group
when it is built, the way network servers are. Secrets are write-only everywhere: the page only says whether one
is set. How InfluxDB writing and reading work: [InfluxDB: storage, writes and reads](/docs/engineering/influxdb/).

### Agents

Our software running on the organization's hosts (D83), in one list with kind, state, version and last contact:
**TV agents** (next to the cameras, managed here: URLs, versions, public hosts, MediaMTX settings, logs, update,
restart), **kiosk players** (paired and managed in the Kiosk app) and **lab PCs** (Smart Buildings). An agent isn't
a device: a device produces data about the world; an agent does work for the platform and may bring devices in.

### Sites

On the Enterprise plan (platform admins always): zc8 installs the organization runs on its own hosts (a VM or a
Pi), each through its site agent `zc-agent` (D84). **New site** gives a one-time code; the site enrolls with it and
keeps its own key. Per site:
- **state:** online, last contact, release, host, data waiting to be sent, containers, health;
- **updates:** approve a signed release; it is applied in the site's maintenance window, after the canary sites,
  and rolled back by the site itself if it isn't healthy;
- **devices and apps:** which of the organization's devices and apps the site's own zc8 holds;
- **commands:** status, resync, logs, restart a service, back up (queued while the site is offline).

A **peer platform** is another zc8 that shares data into this organization (public data, named devices, or all).

## Platform console

`/admin`, for platform admins:
- **Organizations:** every tenant, creating one and inviting its owner, changing plans;
- **Requests:** requests for new organizations (from `/start`);
- **Settings:** every platform setting, such as e-mail, NATS, video and releases (D61). The environment keeps only the database URL and the secrets key.
- **Catalog:** device vendors, models and their sensors;
- **TV agents:** the shared ones, used by organizations with none of their own;
- **InfluxDB 3:** the shared InfluxDB servers, their databases, and which organization each database is assigned to;
- **Sites:** every managed site and peer platform, canary sites, and the signed **releases**;
- **Platform health:** Prometheus checks.
