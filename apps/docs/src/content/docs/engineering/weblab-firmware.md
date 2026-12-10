---
title: "WebLab firmware"
description: "The firmware contract for WebLab rigs."
---

Every WebLab rig (tank level, stepper motor, thermal chamber) is an ESP32 on NATS — the same
architecture as every other NATS device here. The platform runs each rig's simulator
(`apps/api/src/weblab/sim.ts`) until its ESP32 is connected; the simulator is the reference for
what the firmware's control loop does.

```
browser ─▶ apps/api (session + limits + epoch) ─▶ JetStream commands.{org}.{device} ─▶ dispatcher ─▶ cmd.{org}.{device} ─▶ ESP32
ESP32 ─▶ ingest.{org}.{device} ─▶ parser (go-parse devices/imt/weblab.go) ─▶ DATA ─▶ InfluxDB (history)
                                                                          └▶ rt.{org}.{team}.{vis}.{device} ─▶ apps/api ─▶ browsers (SSE)
```

## Identity and setup
1. Register the ESP32 in the Devices app with the rig's model: `weblab_tank`, `weblab_stepper` or
   `weblab_thermal` (catalog: `apps/api/scripts/seed-weblab.ts`), on the WebLab team.
2. Issue its NATS credential (Devices → the device → credential): token `zd1_{device}_{secret}`,
   shown once. The ESP32 logs in with it (`services/nats-auth` grants it `ingest.{org}.{device}`
   and `cmd.{org}.{device}`).
3. In WebLab → the rig → Settings → "Runs on": ESP32 (NATS), and pick the device.

## Readings: ESP32 → platform
Publish to `ingest.{org}.{device}` (org/device as 32-hex tokens) an IngestEnvelope with
`provider: "custom"` and `raw` = one JSON frame per control-loop sample, 2–10 per second:

```json
{ "t": 1794883323151, "e": 7, "v": { "level": 81.2, "sp": 120, "pump": 64.5, "reservoir": 250, "raw": 3100 } }
```

- `t` sample time, Unix ms (NTP-synced); omit to use the arrival time
- `e` the control-session epoch currently applied (see commands)
- `v` the kind's values (keys below); leave a key out when it doesn't apply (no `sp` in manual mode,
  no `target` in speed mode)

| kind | key | unit | sensor_type |
|---|---|---|---|
| tank | `level` | mm | `wl_level` |
| | `sp` | mm | `wl_setpoint` |
| | `pump` | % | `wl_effort` |
| | `reservoir` | mm | `wl_reservoir` |
| | `raw` | counts | `wl_level_raw` |
| stepper | `angle` | ° (0–360) | `wl_angle` |
| | `target` | ° | `wl_setpoint` |
| | `speed` | rpm (signed, ccw < 0) | `wl_motor_speed` |
| | `current` | A | `wl_motor_current` |
| thermal | `temp` | °C | `wl_chamber_temp` |
| | `sp` | °C | `wl_setpoint` |
| | `heater` | % | `wl_effort` |
| | `element` | °C | `wl_heater_temp` |

## Commands: platform → ESP32
Request on `cmd.{org}.{device}` (from `services/dispatcher`), a CommandEnvelope:

```json
{ "command_id": "…", "org": "…", "device": "…", "name": "weblab.params",
  "args": { "epoch": "7", "params": "{\"sp\":150,\"mode\":\"pid\"}" }, "issued_at": "2026-11-17T14:00:00Z" }
```

- `params` is a JSON object with **only the parameters that changed**, already validated against
  the kind's limits by apps/api (`apps/api/src/weblab/kinds.ts` — the list of parameters, their
  ranges, defaults and safe state). Apply them to the running loop at once.
- `epoch`: **ignore any command whose epoch is lower than the highest one you have applied.** The
  epoch goes up every time control changes hands; this is what makes a revoked controller's late
  command harmless. Report the epoch you run in every frame (`e`).
- Reply on the request's reply subject with a CommandAck: `{"command_id": "…", "ok": true,
  "acked_at": "…"}` (or `"ok": false, "error": "…"`) — `packages/go-proto` CommandAck. Commands expire after 15 s in JetStream; an expired setpoint is never retried.
- **Safe state**: when a session ends the platform sends the kind's safe parameters with a new epoch
  (tank: pump off; stepper: driver disabled; thermal: heater off, fan on). The firmware should also
  go to that state on its own if it loses NATS for more than ~30 s.

### Parameters per kind (from kinds.ts)
- **tank** — `mode` manual|onoff|pid, `sp` 0–290 mm, `kp` 0–100, `ti` 0–600 s (0 = no I), `td`
  0–60 s, `T` 0.1–10 s, `hyst` 0–50 mm, `manual` 0–100 %, `a`, `b` (level = a·raw + b), `drain` bool
- **stepper** — `mode` position|speed, `enable` bool, `target` 0–360 °, `rpm` 1–120, `dir` cw|ccw,
  `acc` 5–600 rpm/s, `micro` "1"…"32"
- **thermal** — `mode` manual|pid, `sp` 25–70 °C, `kp` 0–100, `ti` 0–2000 s, `td` 0–300 s, `T`
  0.5–10 s, `manual` 0–100 %, `fan` bool

On boot, the ESP32 starts in the safe state. When a session starts the platform sends the full
current parameter set with the new epoch, so the rig always runs exactly what the page shows.
