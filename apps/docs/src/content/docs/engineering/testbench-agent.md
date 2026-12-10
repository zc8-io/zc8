---
title: "Engine test bench agent"
description: "The agent that connects an engine test bench to zc8."
---

Status: **planned, not built.** We have no access to the bench PCs yet; everything below is the
design to build and validate on a real bench. The server side it talks to exists today.

## What the bench PC must do

A test on one of the 12 benches runs up to ~600 h, with many channels at mixed rates (fast pressures
and torque, slow temperatures). The bench PC (mostly Beckhoff / TwinCAT) must:

1. read the bench's channels while a test runs,
2. never lose data when the network drops (a 600 h test will see outages),
3. stream live to the platform when it can, and catch up when it couldn't,
4. tell the platform when a test starts and ends (and with which engine and parameters).

The engine's own CAN data does **not** go through the bench PC: a zc2x OBU (ESP32) on the engine
streams it over NATS exactly as on the cars (existing firmware), and is linked to the bench as its
"CAN monitor" device. The Race app stays the car's tool; the test bench app reads the same table.

## `tools/bench-agent` (Go, one static Windows binary, like `tools/kiozc-agent`)

```
TwinCAT (ADS)  ─┐                                  ┌─▶ NATS ingest.{org}.{device}   (live, device token zd1_)
CSV / logging   ├─▶ channel map ─▶ disk queue ─────┤
export files   ─┘   (from zc8)     (bbolt/files,   └─▶ upload service (batch files, catch-up after outages)
                                    seq numbers)
                        └─▶ per-second min/mean/max ─▶ same paths, sensor types suffixed / database bench_1s
run start/stop ─────────────────────────────────────▶ POST /api/testbench/agent/runs/start|stop  (device token)
```

### Reading the bench
- **ADS** (Beckhoff's documented AMS/ADS protocol over TCP 48898, local route on the PC): read the PLC
  symbols listed in the channel map using *device notifications* (the PLC pushes on change/cycle),
  so the agent follows the PLC's own sample rate. Preferred.
- **Files**: watch the folder where TwinCAT (Scope / logging / the bench software) writes CSV
  exports — for benches where ADS isn't reachable, and to backfill a test recorded offline.
- If the PCs have the licenses: TwinCAT IoT (TF6701, MQTT) or OPC UA (TF6100) can replace ADS
  without changing anything downstream.
- Never writes to the PLC: no control from the platform (safety boundary).

### Channel map (kept in zc8, downloaded by the agent)
Per bench: PLC symbol (or CSV column) → `sensor_type`, unit, scale/offset, sample rate. Edited in
the test bench app; the agent re-reads it on start and on change. Nobody edits files on the PC.

### Store and forward
Every sample goes to a local disk queue first, with a per-device sequence number. Live sending reads
from the queue; an outage just grows it. The platform's `GAPS` KV + `GET /api/devices/{id}/gaps`
already track missing sequence ranges; the agent re-sends those through the upload service.

### Volume
Example: 200 channels × 100 Hz × 600 h ≈ 43 billion points per test. Hence:
- benches write to **their own InfluxDB** (an `output.influxdb3` service routed to the bench
  devices; read back through read routing — built),
- the agent also sends **per-second min/mean/max** summaries, so a 600 h chart reads ~2 million
  rows instead of billions (the run charts already bucket server-side; they switch to the summaries
  once they exist),
- raw retention is a policy decision (open): keep forever, or N days after the run.

### Run start / stop
The bench software's test start/stop (a PLC variable or the operator's action on the PC) makes the
agent call:

```
POST /api/testbench/agent/runs/start   Authorization: Bearer zd1_{device}_{secret}
{ "name": "...", "procedure": "endurance",
  "engine": { "manufacturer": "...", "model": "...", "serial": "..." },
  "benchParams": { ... }, "ambient": { ... } }
POST /api/testbench/agent/runs/stop    { "status": "completed" | "aborted" }
```

The device must be the bench's "bench" device. An unknown engine is created in the bench's team.

## Open questions (need the bench PC)
1. TwinCAT 2 or 3; is ADS reachable locally; which licenses (IoT/MQTT, OPC UA)?
2. The PLC symbol list (or a sample export file) and the real rates per channel.
3. Is the PC online during tests, or mostly offline (catch-up uploads as the normal path)?
4. Raw data retention.
5. How the bench software signals test start/stop (PLC variable, file, operator).
