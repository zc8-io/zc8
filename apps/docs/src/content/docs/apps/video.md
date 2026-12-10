---
title: Video and screens
description: TVs (every stream of the TV agents), Kiosk (screens run by kiozc-agent) and Drones.
---

Two agents run outside zc8 and dial out to it. Neither needs an open port toward it.

| Agent | Runs on | Serves the app |
| --- | --- | --- |
| **zctv-agent** | A video gateway, next to MediaMTX (CFTV) | TVs |
| **kiozc-agent** | Each screen player: Pi, Linux, Mac, Windows | Kiosk |

Both are configured from the platform.

## TVs

`/{org}/tvs`. Every stream the organization's TV agents carry:
- **security cameras and recorders' channels** (RTSP, read by the nearest agent);
- **drones** (RTMP from DJI apps);
- **pushers:** an encoder or OBS publishing over **RTMP** or **SRT**.

How it works:
- **Viewing:**
  - **video walls** (1, 2×2, 3×3, 4×4, focus) with pages, tours and full screen;
  - streams on the map;
  - a **share link** per stream (one stream live, for a limited time).
- **Playback:** the browser plays **WebRTC** first, then LL-HLS. Streams fall back to the camera's sub-stream when the main one fails.
- **SRT:** the **SRT** button of an SRT stream gives the publish link for an encoder (valid one year). Any stream can be read over SRT by OBS or vMix with a 4-hour link.
- **Adding a camera:** New device › camera. The agent can **discover** ONVIF cameras on its network and **probe** an RTSP URL before you save it.
- **Agents:** they live in **Administration › Agents › TV agents** (shared ones in the platform console). From there, per agent:
  - **Status and resync;**
  - **Logs:** the agent's and MediaMTX's, passwords masked;
  - **Update:** to a new zctv-agent release, checksum verified;
  - **Restart;**
  - **MediaMTX settings:** a safe list only;
  - **Public hosts and the SRT address.**

  See [TV agents](/docs/engineering/media-gateways/).

## Kiosk

`/{org}/kiosk`. Lobby screens and video walls.

1. **Pairing:** install **kiozc-agent** on a player; it shows a code and a QR code. Scanning it (`/pair/{code}`) or typing the code in Kiosk › Players adds the player to the organization. The player reports its monitors.
2. **Screens:** each monitor becomes a screen. A screen shows a **dashboard**, a **playlist** or an **app page**, such as the Safety lobby panels.
3. **Dashboards:** live widgets over the organization's data, designed for the screen size. They can be shared with a revocable link (`/s/{token}`).
4. **Playlists:** dashboards and app pages, each shown for a set time.
5. **Takeover:** "Show on the screens" puts one address on every player (or one) until "Back to normal". It survives player restarts.

The players' presence (online/offline) feeds SRE and the `agent_offline` alerts. Tabs: Players & walls,
Dashboards, Playlists.

## Drones

`/{org}/drones` (phase 1).

**Enterprise aircraft** (DJI Matrice 4T first) connect through DJI Pilot 2's third-party cloud:
1. The pilot opens zc8's `/dji` page on the controller.
2. The pilot types a 6-digit code from the app.
3. The aircraft then appears **live on the map**, with telemetry.

| Tab | What it holds |
| --- | --- |
| **Live** | Aircraft on the map, with telemetry. |
| **Flights** | Tracks and authorizations. |
| **Routes** | Planned in zc8 (WPML), pulled by Pilot 2. |

**Live video** is pushed to a TV agent on zc8's command and shows in TVs. **Consumer aircraft** (Mini 5 Pro
with DJI Fly) send live video only, over RTMP. Roles: operators plan flights and record authorizations;
managers add aircraft, pair controllers and edit routes.
