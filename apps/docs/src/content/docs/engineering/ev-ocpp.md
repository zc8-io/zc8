---
title: "EV charging (OCPP)"
description: "zc8's CSMS for OCPP 1.6J and 2.0.1 chargers."
---

> **Status 2026-11-26**: phases 1-3 are built (1.6J, 2.0.1 with Security Profiles 1-2, smart charging, the EV report);
> backlog (2026-11-30, on hold until asked): Security Profile 3 (client certificates), phase 4 (OCPI, CitrineOS, proxy mode) and payments. Phase 1 is built -- `services/input/ocpp` (CSMS, OCPP 1.6J), the `ev` schema and the
> **xEV Charging** app (`/{org}/ev`). See D60 for what exists; this file stays the plan for the later phases.
> One change from the plan below: the OCPP-J framing is hand-written over `gorilla/websocket` (already in the
> workspace) instead of `ocpp-go`, and the charger password is 20 letters/digits without a prefix (what
> charger configuration pages accept).

## What we want

Electric vehicle chargers (EVSE) become zc8 devices like any sensor: live status and energy on the
maps, Energy Center and alerts, charging sessions per user/team, remote commands, and later smart
charging against the building's power limit. Chargers we buy speak **OCPP** (Open Charge Point
Protocol, Open Charge Alliance); most models on the Brazilian market today speak **OCPP 1.6J**,
newer ones **2.0.1**, and **2.1** (Jan 2025) adds bidirectional charging/V2G and DER control.

## The ChirpStack analogy

| LoRaWAN | EV charging |
| --- | --- |
| End device | Charger (charge point / charging station), one or more connectors |
| Network server (ChirpStack, ThingPark) | CSMS -- Charging Station Management System |
| zc8 mirrors the LNS and forwards uplinks (D30/D53) | zc8 runs a small CSMS itself, **or** reads an external one |
| LoRaWAN frame -> parser decoder | OCPP `MeterValues` -> parser decoder (measurands are spec-defined, not vendor bytes) |

So, like LoRaWAN, two ways in -- and zc8 core treats both as one model (`ev.*` tables, the same app):

1. **Built-in, lightweight CSMS** -- `services/input/ocpp` (Go). Chargers connect straight to zc8.
2. **Integrations** with a CSMS someone else runs -- the ThingPark of EV charging:
   - **OCPI 2.2.1** (the roaming protocol every serious CPO platform exposes): zc8 reads locations/EVSE
     status, sessions and CDRs. Read-mostly; remote start/stop through OCPI commands.
   - **CitrineOS** (LF Energy, open source, OCPP 2.0.1 + 1.6): through its API, when an org already runs it.
   - **Proxy mode** (later): charger -> zc8 -> the operator's CSMS; zc8 relays every frame both ways and
     sees all traffic, so an org keeps its commercial CSMS and still gets zc8's data.

## Why build a small Go CSMS instead of embedding an existing one

- **SteVe**: Java + MySQL, OCPP 1.6 only -- the legacy option.
- **CitrineOS**: modern and complete, but Node + Postgres + Hasura (+ optional message broker/OCPI server):
  a second platform to run. Worth integrating, not embedding.
- **The zc8 pattern is already proven**: `services/input/lns` and the DJI bridge (D53/D54) are small Go
  services that speak one external protocol, write status to Postgres, publish readings to
  `ingest.{org}.{device}`, and take commands from NATS. An OCPP service is the same shape, runs in
  `services/edge` on a Raspberry Pi, and needs no new database or broker.
- **Library**: `github.com/lorenzodonini/ocpp-go` (MIT): OCPP 1.6J (+ security extension) and 2.0.1 over
  WebSocket; 2.1 isn't there yet (gocpp is an alternative that claims 2.1). The library handles framing and
  message validation; zc8 writes only the handlers.

## Architecture (built-in CSMS)

```
charger ──wss://{PUBLIC_URL}/ocpp/{chargePointId}──▶ edge (Caddy) ──▶ services/input/ocpp (N replicas)
   Basic auth: chargePointId + zoc1_ password (Security Profile 1/2; client certs = Profile 3, later)
      │ BootNotification   -> vendor/model/firmware into the device's metadata
      │ Heartbeat / socket -> presence (fleet.agent_events, D50) -> SRE app, alert mode agent_offline
      │ StatusNotification -> ev.connectors (Available/Preparing/Charging/SuspendedEV/Faulted...) + evt.*
      │ Start/StopTransaction (2.0.1: TransactionEvent) -> ev.sessions (meter start/stop, kWh, idTag)
      │ Authorize          -> ev.id_tags (RFID cards -> users; local list pushed to the charger)
      │ MeterValues        -> ingest.{org}.{device} (provider "ocpp") -> parser -> DATA / rt / InfluxDB
      ▼
NATS ocpp.cmd.{charger}: the replica holding that charger's socket subscribes while it is connected
(no queue group), so apps/api publishes a command without knowing which replica has it -- like dji.cmd.*.
```

- **Parser decoder** `packages/go-parse/devices/ocpp`: OCPP measurands -> `sensor_type`s:
  `Energy.Active.Import.Register` -> energy (Wh), `Power.Active.Import` -> power (W), `Current.Import`
  per phase, `Voltage`, `SoC` (%), `Temperature`; connector = `device_index`. Context `Sample.Periodic` vs
  `Transaction.Begin/End` kept as a tag. One decoder for every OCPP charger (like `dji` for aircraft).
- **Catalog**: connectivity `ocpp` (new `device_type`); vendors/models per charger (connector count,
  max power, OCPP version). The New device form (D55) for an OCPP model asks the charge point id, creates
  the password once and shows the URL + credentials to type in the charger's configuration page.
- **Commands** (the D33 command engine's pattern, audited in `ev.commands`): RemoteStart/Stop, Reset,
  UnlockConnector, ChangeAvailability, TriggerMessage, Get/ChangeConfiguration, SetChargingProfile;
  UpdateFirmware later. Never a command a user didn't approve; payloads are spec messages, not bytes.
- **App** `ev` (`/{org}/ev`, org app, D43 grants): chargers on a map/list with live connector state,
  sessions (who, kWh, duration, cost estimate), RFID cards, per team/user energy; commands for operators.
- **SRE**: chargers connected/offline, faulted connectors, stuck transactions, cert expiry -> D56 checks.

## Smart charging (phase 3)

A leader job reads the site's main meter (Energy Center, D23/D46) and the chargers' power, and keeps the
sum under a configured limit by sending `SetChargingProfile` (TxDefaultProfile / per-transaction limits)
-- with a safe fallback profile stored in the charger for when zc8 is unreachable.

## Phases

1. **Built-in CSMS, OCPP 1.6J**: Boot, Heartbeat, Status, MeterValues, Start/StopTransaction, Authorize;
   remote start/stop, reset, unlock; decoder; `ev` schema; New device form; SRE checks; `tools/ocpp-sim`
   (charger simulator, like `tools/device-sim`) for tests and load.
2. **OCPP 2.0.1** + Security Profiles 2/3, TriggerMessage, configuration views, firmware status.
3. **Smart charging** with the Energy Center.
4. **Integrations**: OCPI 2.2.1 client, CitrineOS connector, proxy mode.
5. **OCPP 2.1** (V2G/bidirectional, DER) when the library supports it.

Payments/roaming billing are out of scope until asked for (OCPI tariffs/CDRs are the door).

## Phase 1 hardware (2026-11-26)

| Charger | What it is | OCPP | Notes for zc8 |
| --- | --- | --- | --- |
| **ABB Terra AC W22** | 22 kW AC wallbox, one Type 2 connector | **1.6J** (JSON over WebSocket; ABB's *OCPP 1.6 Implementation Overview*) | Ships pointed at ABB's ChargerSync cloud; switched to a third-party OCPP server (zc8's URL + id + password) in ABB's TerraConfig app. Firmware updates can go through OCPP. A known issue: firmware **≤ 1.8.21** answers badly when a CSMS auto-detects measurands -- zc8 sets `MeterValuesSampledData` explicitly (energy, power, current, voltage) instead of probing. |
| **ABB EVLunic Pro M** (master) + **Pro S** (slaves) | AC wallboxes in a *local charging network*: slaves reach the master over a router/switch; the master does the **local load management** | 1.6J (manual section "OCPP backend") | Only the Pro M can be master. To confirm on site, from the configuration manual: whether each Pro S opens its own OCPP connection or the master speaks for the network (several connectors/stations behind one connection). The built-in CSMS handles both shapes. While the master balances locally, zc8 must not fight it with `SetChargingProfile` -- smart charging (phase 3) either sets the master's site limit or stays off for that network. |

So phase 1 is **OCPP 1.6J only**, and the first test is the Terra AC W22 (one charger, one connector,
the documented implementation), then the EVLunic network.

## Open questions (needed before phase 1)

- EVLunic: does each Pro S connect to the CSMS, or only the Pro M? (Its manual, "OCPP backend" / "Load
  management in the local charging network".) Firmware versions of all units.
- How do they reach zc8 (Wi-Fi/Ethernet/4G)? The CSMS URL must be reachable from them (`PUBLIC_URL`, TLS:
  `wss://`; Security Profile 1 = Basic auth over TLS).
- RFID cards: one per user? Shared with access control / Warehouse badges?
- Keep ChargerSync (ABB's cloud) in parallel? OCPP 1.6 allows one CSMS per charger -- zc8's proxy mode
  (phase 4) is the way to keep both.
