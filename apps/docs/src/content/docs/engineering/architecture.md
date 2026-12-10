---
title: "Architecture"
description: "The platform's architecture: tenancy, schemas, services and how they fit."
---

Status: proposal (2026-11-13). Describes where the org/team/app model in `apps/api` + `apps/web`
should go so the same platform serves a university (zc8.example.com today), and later cities,
states, companies, farms, and any vertical — without a code branch per customer type.

## 1. The core idea

"Smart campus" is not a product, it's an instance of a general pattern:

> **A tenant operates one or more physical sites. People in that tenant work in teams. Teams
> use apps. Apps read data from things placed in the sites.**

A university, a city hall, a farm co-op and a factory all fit that sentence. Only the
*vocabulary* and the *app bundle* change, never the model. So nothing in code should ever
branch on "is this a university?" — verticals are **templates + app bundles**, not forks.

## 2. The six primitives

| # | Primitive | What it is | Exists today? |
|---|---|---|---|
| 1 | **Organization** (tenant) | Billing + isolation boundary. University, city, company, farm. | ✅ `auth.organization` |
| 2 | **Member** | A user's membership in an org, with an org role (owner/admin/member/…). | ✅ `auth.member` |
| 3 | **Team** | A group of *org members* with a purpose: racing, maintenance, CIPA, agro lab. | ✅ `auth.team` + `projects.projects` |
| 4 | **Site / asset tree** | The physical world: campus → building → floor → room → equipment. City → district → street → pole. Farm → field → silo. | ✅ `public.assets` tree, `organization_id` + `asset_type`; a root asset is a site |
| 5 | **App** | A feature (telemetry, maps, maintenance, safety, displays, reports). Code-defined catalog. | ✅ `APP_CATALOG` + `projects.org_apps` / `projects.team_apps` |
| 6 | **Thing** | Device → sensors, attached to an asset. Data flows through NATS → InfluxDB3. | ✅ registry + NATS pipeline (scales well) |

Plus two cross-cutting ones that already exist: **resource grants** (`access.resource_grants`,
fine-grained "which asset/sensor") and **public surfaces** (public pages, TV panels).

```
Organization (imt)
 ├─ Members (auth.member, org role)
 │    └─ Teams = subsets of members  ── racing · maintenance · cipa
 │          └─ enabled apps (team_apps)
 ├─ Installed apps (org_apps -- what the org has / pays for)
 ├─ Sites (asset tree roots)  ── Campus São Caetano · Campus São Paulo
 │     └─ buildings → rooms → equipment ← devices → sensors
 └─ Public surfaces: public pages · public dashboards · displays (videowall/TVs)
```

## 3. The gap: "where data lives" ≠ "who opens the app"

Today the rule is "each app lives at exactly one level, decided by the data it reads": org apps
(`/{org}/maps`) vs team apps (`/{org}/{team}/telemetry`). That rule is right **for URLs and data
scope** — keep it. What's missing is the second axis: **who gets to use it**.

The maintenance team is the example that breaks the current model:

- It needs **org-wide data**: the whole campus asset tree, every building's sensors (maps).
- But it also owns **team-specific work**: work orders, maintenance plans, its technicians' queue.
- And racing members should *not* see the maintenance work-order queue, while the CIPA team
  should see safety apps and nobody else needs them.

So split into two independent axes:

| Axis | Question | Values | Decides |
|---|---|---|---|
| **Data scope** (per app, in code) | Whose data does this app read? | `org` · `team` | The URL level (`/{org}/app` vs `/{org}/{team}/app`) and the query filter |
| **Access** (per tenant, in DB) | Who may open it? | org role, team membership, user grant | Sidebar visibility + route guard |

And two DB tables to express access:

```
org_apps      (organization_id, app_slug, plan, installed_at)       -- the org HAS this app (entitlement / billing)
team_apps (team_id, app_slug)                                      -- this team USES it
```

Resolution rule for "can user U open app A in org O":

1. A must be in `org_apps` for O (not installed → 404, never just hidden).
2. U is an org `owner`/`admin` → yes.
3. Otherwise U must be in at least one team of O whose `team_apps` includes A.
4. Inside the app, row-level visibility comes from `resource_grants` (asset subtree / sensor).

Consequences:
- **Org-scoped apps become grantable to teams**: enable `maps` + `maintenance` for the
  maintenance team, `safety` for the CIPA team, without moving their URLs.
- **The CIPA committee becomes a team.** `committees.workplace_committees` already has
  `team_id`; the committee's member list should *be* the team's member list (`auth.team_member`)
  rather than a parallel one. `committee_members` keeps only what a team doesn't model
  (role chairperson/secretary, mandate dates, elected/appointed).
- A user who is in two teams sees the **union** of their apps. The sidebar becomes
  "my apps", not "every app that exists".

### Team roles

Better Auth's `team_member` has no role. Add `projects.team_roles (team_id, user_id, role)` with
`lead | member | viewer` (or use Better Auth's access-control plugin with custom roles). A
maintenance *lead* assigns work orders; a *technician* executes them.

## 4. Apps as a catalog with a manifest

Replace the scattered `ORG_APPS` / `TEAM_APPS` / literal links in `$org/index.tsx` with one
manifest per app, shared by api + web (`packages/apps-catalog`):

```ts
defineApp({
  slug: "maintenance",
  dataScope: "org",            // URL /{org}/maintenance, reads org-wide assets
  verticals: ["campus", "city", "industry", "agro"],
  permissions: ["view", "operate", "admin"],
  requires: ["assets"],        // depends on the asset tree being populated
  label: { pt: "Manutenção", en: "Maintenance" },
  icon: "Wrench",
});
```

Three tiers of apps (the third already has a placeholder route, `$org/$project/apps/$slug`):

| Tier | Built by | Example | Deploy |
|---|---|---|---|
| **Core apps** | zc8 developers | maps, registry, maintenance, safety, displays | code |
| **Vertical apps** | zc8 developers, enabled per vertical | racing telemetry, irrigation, street lighting | code, off by default |
| **Custom apps / dashboards** | tenant users | "Bloco H energy board" | a stored JSON spec rendered by a generic block engine — no deploy |

## 5. Maintenance — the first app that crosses sensors and people

Maintenance is where the "sensors scale great" side meets the "teams scale too" side:

```
sensor reading ─▶ rule (threshold / no-data / anomaly) ─▶ alert ─▶ work order ─▶ assigned technician
   (NATS DATA)        (alert rules, org-scoped)           (evt)   (maintenance app)   (team member)
```

Minimal tables (schema `maintenance`, all with `organization_id`):
`work_orders (asset_id, team_id, status, priority, assignee_id, source_alert_id, …)`,
`maintenance_plans (asset_id, recurrence, checklist jsonb)`, `alert_rules (scope asset/sensor,
condition, target_team_id)`. Same work order model fits a campus HVAC unit, a city streetlight,
or a farm's irrigation pump — only the asset tree differs.

## 6. Displays (videowall / remote TVs)

The existing `/public/tv/*` pages are hardcoded routes. Generalize into the **displays** app
(org-scoped, enabled for whichever team runs the lobby screens):

```
dashboards  (id, organization_id, team_id?, spec jsonb, visibility: private|org|public)
playlists   (id, organization_id, items: [{dashboard_id, seconds}])
displays    (id, organization_id, site_asset_id, name, playlist_id, pairing_code, token_sha256, last_seen_at)
```

- **Pairing**: TV opens `zc8.io/d` → shows a 6-digit code → an admin types it in the displays app
  → TV receives a long-lived **display token** (a device identity, not a user session — same
  idea as the NATS `zd1_` device tokens). No keyboard login on a TV, ever.
- **Data**: TV subscribes to `pub.{dashboard}.{widget}` (already reserved in the NATS design,
  currently a no-op in `services/parser`) with read-only grants scoped to its playlist.
- **Ops**: `last_seen_at` heartbeat via `evt.…online|offline` → the displays app shows which
  TVs are dark; playlists change remotely without touching the TV.
- `/public/tv/work` and `/public/tv/visitors` become the first two seeded dashboards.

## 7. Multi-tenancy at every layer

| Layer | Today | Needed |
|---|---|---|
| Postgres (platform tables) | `organization_id` on projects/content/committees/access ✅ | Add it to `assets`, `devices`, `sensors` (registry is single-tenant!). Then RLS keyed on a `app.current_org` setting. |
| CIPA DB | separate, single-tenant | Migrate into `committees` (already designed for it). |
| NATS | subjects already carry `{org}`/`{team}` ✅ | Per-org accounts only if a tenant needs hard isolation. |
| InfluxDB3 | one `iot_sensors` db | Add `org` tag now (cheap); per-tenant database for large tenants (a city) later. |
| Web routes | `KNOWN_ORGS`/`KNOWN_PROJECTS` allowlists | Real membership lookup (one endpoint: `GET /api/me/context` → orgs, teams, apps). |

## 8. Domains: zc8.io and white-label

```
zc8.io/                     platform landing
zc8.io/{org}/…              default home for every tenant
zc8.example.com/…               custom domain → org "imt"
```

Add `org_domains (hostname, organization_id, is_primary)`. On a custom domain the paths stay
**identical** (`zc8.example.com/imt/maintenance`), the root just redirects to `/{org}` and the theme
comes from the org (logo/colors in `organization.metadata`). One route tree, no per-domain
builds. Better Auth `trustedOrigins` reads from the same table.

## 9. Scaling beyond universities

| Vertical | Org | Sites (asset roots) | Typical teams | App bundle |
|---|---|---|---|---|
| University | IMT | campuses | maintenance, CIPA, racing, labs | maps, maintenance, safety, telemetry, displays |
| City | Prefeitura X | districts / public buildings | public works, civil defense, transit | maps, maintenance, alerts, displays, public dashboards |
| State / county | Governo Y | cities (or sub-orgs, see below) | environment, infrastructure | reports, maps, public dashboards |
| Company / industry | Fábrica Z | plants → lines → machines | maintenance, EHS, production | maintenance, safety, telemetry |
| Agro | Fazenda W | farms → fields → silos | field ops, agronomy | maps, irrigation, weather, maintenance |

A **vertical template** = seed of default teams + `org_apps` + asset-type vocabulary
(e.g. "building/floor/room" vs "field/plot/silo"). Creating a tenant from a template is one
transaction; everything after is configuration.

**Hierarchy of tenants** (state → county → city): don't nest orgs yet. Add an optional
`parent_organization_id` later for *federation* (a state reading aggregated public dashboards
of its cities) — data still belongs to each city's org.

## 10. Roadmap

Superseded for everything after phase 2 by the build order in `DECISIONS.md` (decision register,
2026-11-13); rows below are kept as history.

| Phase | Deliverable | Unblocks |
|---|---|---|
| ✅ 0 | `maintenance` team; `project_modules` drives team apps in sidebar + team home | per-team app lists |
| ✅ 1 | `GET /api/me/context` (`apps/api/src/access/apps.ts`) → replaced `KNOWN_ORGS`/`KNOWN_PROJECTS`; `projects.org_apps`; access rule §3 behind `requireApp(slug)` on every app route; catalog in `@zc8/types` | real multi-org, apps granted to teams |
| ✅ 1b | zc8 schema merge (§11): UUIDv7 everywhere, `organization_id` on registry, device catalog, device groups, credentials, commands, billing, dashboards/displays; NATS stubs generated from Postgres | one schema for the official repo |
| ✅ 2 | §3 enforced on every API data route (`src/access/guard.ts`, service token for internal callers, `LEGACY_DATA_ORG` for pre-tenancy data); registry org-scoped; composite same-org FKs; parser/nats-auth/upload read Postgres (`packages/go-infra/postgres`); verified with a second tenant | a 2nd tenant safely |
| 2c | ✅ Postgres RLS as defense-in-depth (`zc8_tenant` role + per-request `app.org`, DECISIONS.md D7 step 7); InfluxDB tenancy for the NATS path (`data-influxdb3` writes every org into one database — route per org or add an `org` tag); display tokens to close the public CIPA TV reads | hardening |
| 2b | zc8 transport layer: service registry + per-service configs + integration profiles (see §11 "not yet merged") | adapters configured from the UI |
| 3 | Maintenance app (work orders + alert rules) | first cross team/sensor workflow |
| 4 | Displays app (pairing, playlists, `pub.*` fan-out) | videowall / remote TVs |
| 5 | `org_domains` + zc8.io; vertical templates; tenant self-signup | SaaS onboarding |
| 6 | Custom dashboards (tier-3 spec engine) | tenants build their own |

## 11. Schema map (zc8 merge, 2026-11-13)

Merged from the earlier zc8 repository (`apps/api/src/db/schema.ts`, the admin console in
`apps/web/src/components/admin-dashboard.tsx`) into this repo's structure and NATS subjects, so
this repo can later be merged back as the official one.

**Identity rule:** every org, team, user, device, sensor, asset, group, dashboard, display, plan
… id is a **UUIDv7** (`uuid` column, DB default `uuidv7()`, Better Auth via `Bun.randomUUIDv7()`).
At the NATS boundary the same id is written as 32 lowercase hex (`subjectToken()` in
`@zc8/types`). zc8 used `bigserial` for orgs/teams/apps — not carried over.

| Postgres schema | Tables | zc8 equivalent |
|---|---|---|
| `auth` (Better Auth) | `user` (+ admin plugin `role`: platform `admin`), `session`, `account`, `verification`, `organization`, `member` (org role), `team`, `team_member` (+ `role` lead/member), `invitation` | `users`, `organizations`, `organization_members`, `teams`, `team_members`, `user_roles` |
| `projects` | `projects` (team companion), `org_apps`, `team_apps`, `org_domains` | — (new) |
| `billing` | `plans` (limits), `subscription` (Better Auth Stripe-plugin shape, `reference_id` = org) | `user_plans_config`, `users.plan` |
| `public` (registry) | `assets` (sites), `devices`, `sensors`, `device_buses`, `modbus_channels`, `device_vendors`, `device_models`, `device_model_sensors`, `device_credentials`, `device_groups`, `device_group_devices`, `device_group_sensor_types`, `commands`, view `nats_device_profiles` | `devices`, `device_vendors`, `device_models`, `device_sensors`, `applications`, `application_devices`, `application_sensor_types`, `command_log` |
| `dashboards` | `dashboards`, `playlists`, `playlist_items`, `displays` | — (new) |
| `content`, `access`, `committees` | unchanged shape, uuid FKs | — |

**Naming:** "apps" = UI features (maps, telemetry, safety, displays…). zc8's "applications"
(team-owned device groupings) are **device groups** here.

**Plans:** the org is the customer. `billing.subscription` → `billing.plans` limits, enforced by
Better Auth's own organization hooks (`maximumTeams`, `membershipLimit`) via
`src/billing/limits.ts`; who may *create* an org is platform policy
(`allowUserToCreateOrganization`: platform admins until self-service signup). Turning on
`@better-auth/stripe` later reuses `subscription` as-is.

**Deliberately not merged (yet):**
- zc8 service registry (`services`, `service_providers`, 11 `service_*_config` tables) and
  `integration_profiles` — the transport/adapter configuration layer (roadmap 2b).
- `application_nats_credentials` (stored NKey seeds + JWTs): replaced by the auth-callout design
  (`services/nats-auth`) — credentials are minted, never stored.
- `application_sensor_values` (last-N cache in Postgres): replaced by NATS KV `LAST`.
- `devices.connection_status` / `last_heartbeat`: volatile state lives in `evt.{org}.{device}` and
  KV `LAST`, not Postgres rows.
- zc8's custom HS256 JWT + SHA-256 passwords: replaced by Better Auth (scrypt, sessions).
