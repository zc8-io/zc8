---
title: Labs, vehicles, manufacturing and testing
description: WebLab, Vehicle telemetry (Telemetry and Race Analysis), Manufacturing, Engine Test Benches and Irrigation.
---

## WebLab

`/{org}/weblab`. Real experiments, called **rigs**, that people control remotely, one at a time, while others
watch live.

- **Kinds:** each rig is of a kind defined in code, with its parameters, limits, safe state and live values:
  - a two-tank **level control** loop (manual, on/off, PID);
  - a **stepper motor;**
  - a **thermal chamber.**
- **Driver:** a rig runs either on an **ESP32** over NATS (driver `device`) or on the built-in **simulator** (driver `sim`).
- **Control queue:** one person controls at a time, for a set number of minutes. Others wait in the queue.
  - When a session ends, the rig returns to its **safe state**.
  - Managers can grant, reorder, extend and revoke sessions.
- **Audience:** each rig is open to its team or to the **whole organization**. Opening one to the organization gives every member WebLab, without joining a team.
- **Watching:** a rig can have a public **watch link** (`/lab/{token}`): live, view only, no names.
- **Who may switch a rig on or off:** organization owners/admins, the rig team's leads, and teams with a manager grant.

**Simulated or live.** Each rig runs in one of two modes, chosen in its settings:
- **Simulated** (driver `sim`): the built-in simulator plays the plant. The rig is always marked
  **Simulated**: in the rig list, on the rig page and on the public watch link. Its values stay in the API's
  memory and are never written to InfluxDB.
- **Live** (driver `device`): the rig shows only its ESP32's data, arriving over NATS; the simulator doesn't run.

**Current state:** the three IMT rigs (Controle de nível, Motor de passo, Câmara térmica) run in simulated
mode and are switched on again (D64, amended 2026-12-04). They switched off on 2026-12-01 under D64; while off,
members didn't see WebLab, because a rig opens WebLab to the whole organization only while it is switched on.
A rig moves to live mode when it gets its ESP32. See [WebLab firmware](/docs/engineering/weblab-firmware/).

## Vehicle telemetry

A workspace with two apps.

**Telemetry** (`/{org}/telemetry`): a vehicle's CAN telemetry live:
- pick the device and the CAN messages;
- link and connection badges show whether data is flowing;
- charts update in real time.

**Race Analysis** (`/{org}/race`): sessions from the logged CAN telemetry, or an imported log (i2 Pro, MoTeC,
RaceStudio CSV/TSV):
- synced charts and the GPS track;
- laps from a start/finish beacon, a lap table with best and Δ;
- lap overlay by distance and a delta-time trace against a reference lap.

The analysis runs in the browser.

## Manufacturing

`/{org}/manufacturing` (was "Industry Process" until D80): a team's
production and assembly lines as ordered **blocks** of assets (robots, conveyors, stations), each with its
devices' live values. Team leads edit their team's lines. Its data class is `manufacturing` (default 365 days,
chosen per InfluxDB server).

## Engine Test Benches

`/{org}/testbench`, its own menu entry since D80. Engine testing is a service (benches, the engines tested on
them, runs), not a production process, so it no longer shares a menu entry with Manufacturing. Its data class
is `testbench` (90 days, like vehicles).
- **Benches:** fixed assets.
- **Engines:** tested on them.
- **Runs:** each run's data, read from the InfluxDB its devices write to.
- The bench PC can report through the test-bench agent; see [Test bench agent](/docs/engineering/testbench-agent/).
- Teams are granted benches (scope "items"). Operators record runs; managers manage benches.

## Irrigation

`/{org}/irrigation`:
- **Sites:** irrigated areas (a soccer field, an experimental plot), drawn to scale in meters.
- **Elements:** sprinklers, valves, pumps, tanks, pipes, zones, soil probes by depth, hydrometers, pressure and weather.
- **Live tab:** soil moisture by depth and the other live values on the layout.
- **Edit tab:** the layout.
- **Experiments tab:** agronomy experiments run on a site, and the field log.

Roles: operators write the field log; managers edit layouts and experiments.
