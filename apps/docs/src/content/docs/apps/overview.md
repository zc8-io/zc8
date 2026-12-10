---
title: How apps work
description: Organizations, teams and apps in zc8 — who opens what, and the list of every app as it works today.
---

zc8's features are **apps**. An organization (a campus, a company) has **one** of each app it uses, over
all of its own data: one Energy Center, one TVs app, one WebLab. Teams don't get copies of an app; they get
**access** to it. This page explains that model and lists every app. The pages that follow describe each app
as it works today, grouped by area:

- [Devices and data](/docs/apps/data/): Devices, Sensor map, Live, Alerts & Reports
- [Campus operations](/docs/apps/campus/): Energy & Water, Smart Buildings, Facilities, Inventory, Safety, xEV Charging
- [Video and screens](/docs/apps/video/): TVs, Kiosk, Drones
- [Labs, vehicles, manufacturing and testing](/docs/apps/labs/): WebLab, Vehicle telemetry, Manufacturing, Engine Test Benches, Irrigation
- [Administration and operations](/docs/apps/administration/): SRE, the organization's Administration, the platform console

## Organization, team, app

| Concept | What it is | Example |
| --- | --- | --- |
| **Organization** | A tenant. It owns devices, assets, apps and members. | `imt` |
| **Team** | A group of members inside an organization. | "Racing Team", "Maintenance" |
| **App** | A feature the organization has installed, over the organization's data. | Energy Center |

- **Installed apps** come from the organization's **plan**: changing the plan installs or removes apps.
- **Who opens an app:**
  - Organization **owners and admins** open every installed app and can do everything in it.
  - A **team** gets a **grant** on an app (Administration › Teams):
    - **Roles:** viewer, operator or manager.
    - **Scopes:** the whole organization, the team's own devices, some assets, some device groups, or some of the app's items (test benches, irrigated areas, aircraft).
    - Team members open the app with what the grant allows. `?team=` in the address opens that team's view.
  - Some apps can be opened by **every member** of the organization, without a team:
    - Smart Buildings, when installed with the "whole organization" audience (students searching software and booking rooms);
    - xEV Charging (members charge their own vehicles);
    - WebLab, when a rig is open to the organization and switched on.
- **What the roles mean** depends on the app. For example:
  - in Facilities, viewers report problems, operators (technicians) work on work orders, and managers triage and close;
  - in Drones, operators fly and managers add aircraft.
- **Devices belong to the organization.** Every app user sees them, unless a device is restricted to its team; then only that team and owners/admins see it.

## Public and private pages

| Page | Who can open it |
| --- | --- |
| `/{org}` and `/{org}/{team}` | **Everyone.** The organization's and teams' home pages (text edited in Administration › Public site). |
| `/{org}/{app}` | **Signed-in members who may use that app.** Every app is private. |
| `/s/{token}` | **Anyone with the link.** A shared kiosk dashboard or a Safety lobby panel; revocable. |
| `/lab/{token}` | **Anyone with the link.** Watch a WebLab rig live, without control; revocable. |
| A TVs stream's share link | **Anyone with the link.** One stream live, for a limited time. |

## Menus: workspaces

The sidebar lists Home, **Apps** (the launcher: the apps you can open first, then the others with the reason
you can't) and the organization's teams.

- **Workspaces:** related apps appear as one entry with tabs on top:
  - **Alerts & Reports:** Reports, Alerts;
  - **Smart Buildings:** Smart Buildings, Facilities;
  - **Energy & Water:** Energy Center, Water Center;
  - **Vehicle telemetry:** Telemetry, Race Analysis.
- Each tab is still its own app with its own access: someone with only Facilities sees only that tab.

## Every app

| App | Address | What it's for | State |
| --- | --- | --- | --- |
| Devices | `/{org}/devices` | **Registry and provisioning:** devices, assets, sensors, groups, Modbus channels, queries, the LoRaWAN mirror, tasks | In use |
| Sensor map | `/{org}/maps` | Assets and sensors on the campus map, with layers (flows, facilities requests, drones) | In use |
| Live | `/{org}/live` | Everything arriving right now, with real-time charts you pin | In use |
| Alerts | `/{org}/alerts` | **Rules** on live or stored data; e-mail and in-app notifications | In use |
| Reports | `/{org}/reports` | **PDF or spreadsheet reports**, downloaded, e-mailed or scheduled | In use |
| Energy Center | `/{org}/energy` | Consumption, demand, power quality and cost from the electrical meters | In use |
| Water Center | `/{org}/water` | Consumption, tank levels and hydrometers | In use |
| Smart Buildings | `/{org}/buildings` | Buildings, floors and rooms on floor plans; room bookings; software on lab PCs | In use |
| Facilities | `/{org}/facilities` | Report a problem; work orders until it's fixed | In use |
| Inventory | `/{org}/inventory` | The asset register: items with their inventory numbers (barcode, QR, RFID), where they are, the devices they are | In use |
| Safety | `/{org}/safety` | Workplace and public incident crosses, monthly reports, lobby panels | In use |
| xEV Charging | `/{org}/ev` | **OCPP chargers:** members charge; managers run chargers, prices and RFID cards | In use (OCPP 1.6J and 2.0.1) |
| TVs | `/{org}/tvs` | Every stream of the TV agents: cameras, recorders, drones, RTMP/SRT pushers | In use |
| Kiosk | `/{org}/kiosk` | Lobby screens and video walls run by kiozc-agent: dashboards, playlists, takeover | In use |
| Drones | `/{org}/drones` | **DJI aircraft:** live map and telemetry, flights, authorizations, routes, live video | Phase 1 |
| WebLab | `/{org}/weblab` | Real experiments controlled remotely, one person at a time | In use, simulated rigs marked "Simulated" (see [WebLab](/docs/apps/labs/#weblab)) |
| Telemetry | `/{org}/telemetry` | A vehicle's CAN telemetry live | In use |
| Race Analysis | `/{org}/race` | Laps, channels and overlays of a logged session | In use |
| Manufacturing | `/{org}/manufacturing` | Production and assembly lines as blocks of assets and their devices, live | In use |
| Engine Test Benches | `/{org}/testbench` | Benches, engines and each run's data | In use |
| Irrigation | `/{org}/irrigation` | **Irrigated areas to scale:** live soil by depth, agronomy experiments | In use |
| SRE | `/{org}/sre` | What is up, down, failing or waiting | Owners/admins |

**No simulated data (D64):** demo data no longer feeds the real apps. The device simulator, the demo test-bench PC and the local charger simulators are switched off; nothing was deleted.
The rows created by the `--demo` seeds (demo building, inventory items, example irrigation site, demo test
bench) are still in the database.
