---
title: "TV agents (video gateways)"
description: "How MediaMTX gateways, the zctv-agent and apps/api work together."
---

RTSP cameras reach browsers through **video gateways**. A gateway is one **MediaMTX** plus its
**zctv-agent** sidecar (`services/zctv-agent`), always sharing localhost. Many gateways can exist:
in the platform's own stack, on a host machine in a campus rack next to the cameras, or as pods in
Kubernetes. They all work the same way.

```
                      ┌──────────────── one gateway (pod / compose pair / host) ────────────────┐
camera ─RTSP (LAN)──▶ │ MediaMTX  ◀─control API (127.0.0.1:9997)─  zctv-agent ──HTTPS out──────┼──▶ apps/api
                      │   │  auth hook (127.0.0.1:9996) ─────────────▶   ▲                         │    POST /api/tv/agent/sync
                      └───┼─────────────────────────────────────────────┼─────────────────────────┘    (long-poll: paths + signing key)
browser ◀─WebRTC UDP/TCP 8189, WHEP 8889 / HLS 8888 (Ingress/edge TLS)───┘
browser ──GET …/cameras/:id/play──▶ apps/api: checks the viewer, signs a token with that gateway's key
```

- **apps/api never connects to a gateway.** The agent only dials out, long-polling
  `POST /api/tv/agent/sync` with its token (`ztv1_…`). The response carries its paths
  (`cam/{camera id}`, decrypted RTSP sources, pulled on demand over TCP) and the gateway's signing
  key. A camera change wakes the poll at once. After every poll the agent makes MediaMTX's `cam/*`
  paths match the list, so a restarted MediaMTX gets them back within one poll.
- **The agent is MediaMTX's auth hook.** To read, a viewer needs a play token signed with *this
  gateway's* key for *that* path (4 h, in the URL query). Publishing is allowed only on `pub/*`,
  with a publish token, for cameras that push. The control API is reachable from localhost only.
  No call goes back to apps/api per viewer, and a leaked key opens only that gateway's cameras.
- **If apps/api goes down**, the agent keeps the last paths and key it had, so viewers already
  holding tokens keep watching.
- **Which gateway carries a camera** (`apps/api/src/media/gateways.ts` `assign`):
  1. The camera's pinned gateway, if it has one.
  2. Otherwise, one of the org's own gateways.
  3. Otherwise, a shared (platform) gateway.

  Within a pool, weighted rendezvous hashing over the camera id picks, preferring gateways whose agent
  checked in within the last 90 s. Each gateway's share follows its **capacity weight** (1-100, set in
  its form). Adding a gateway moves only the cameras it now wins, about its share, and never shuffles
  cameras between the others. When a gateway stops, only its own cameras move (failover), and they come
  back when it returns.

## On NATS (D74)

Since zctv-agent 0.4.0 the agent also connects to NATS, the way kiozc-agent does for TVs. The first HTTPS
sync answer says where NATS is; the agent then signs in with the same gateway token (`ztv1_`), which
services/nats-auth turns into an identity limited to that gateway's subjects:

| Subject | Direction | What |
| --- | --- | --- |
| `zctvapi.{gw}.config` | agent → apps/api | "send me my config" (on connect, on `resync`) |
| `zctv.{gw}.config` | apps/api → agent | the config: paths, signing key, cameras to watch, public addresses; pushed again on every change |
| `zctv.{gw}.hb` | agent → apps/api | every 15 s: versions, uptime, paths, last error; sets the agent online/offline (SRE, fleet events) |
| `zctv.{gw}.rd` | agent → apps/api | camera readings (reachable, events) -> `ingest.{org}.{device}` |
| `zcmd.{gw}` | apps/api → agent (request-reply) | `status`, `resync`, `restart`, `probe` (read a camera on the agent's network), `discover` (ONVIF WS-Discovery) |

`{gw}` is the gateway id as 32 hex. While NATS is unreachable the agent falls back to the HTTPS long-poll
and readings endpoint, so a gateway whose network blocks NATS still plays cameras; only the commands
(and with them network search and reading a camera through the agent) need NATS. `NATS_URL` on the
agent overrides the address apps/api gives (in-cluster or in-compose NATS); `NATS_DISABLED=true` keeps it
on HTTPS.

**Public addresses.** The addresses viewers' WebRTC media reaches a gateway on (its LAN IP, public IP or DNS
name) are set in the gateway's form in zc8; the agent applies them to MediaMTX (`webrtcAdditionalHosts`),
so a machine that changes IP is fixed in the platform. Empty: the machine's own `MEDIA_PUBLIC_HOSTS`.

**Finding cameras.** "Find cameras on the network" in Devices › New device asks an online agent for an
ONVIF WS-Discovery search (multicast on its own network segment: run the agent with host networking, as
`gateway-compose.yaml` does; Docker Desktop's VM is not on the LAN). "Read from the device" is done by the
agent too when one is online, and by apps/api otherwise.

## Managing an agent from zc8 (D77)

Everything goes over the agent's NATS link; nothing has to reach the gateway.

- **MediaMTX settings** -- the gateway form's JSON field: an allowlist (log level, timeouts, queue and UDP
  sizes, RTSP transports, HLS variant and segments, WebRTC timeouts). The agent patches only what differs,
  re-applies after a MediaMTX restart, and restores MediaMTX's own value when a key is removed. Some keys
  restart MediaMTX's listeners (viewers reconnect in seconds).
- **Logs** -- the agent's last 2000 lines, and MediaMTX's own when `MEDIAMTX_LOG_FILE` points into a
  directory both containers share (the compose files and the Helm chart mount a 16 MB tmpfs at `/logs`).
  Credentials in URLs are masked.
- **Update** -- build a release with `services/zctv-agent/release.sh` (Linux amd64/arm64/armv7 + a
  `manifest.json` with each file's SHA-256), host it anywhere the API can fetch, and set
  `media.agentManifestUrl` in Administration > Settings. "Update to x.y.z" sends the agent the file for its
  platform; it downloads it through its own API, checks the checksum, keeps it in `STATE_DIR` (a volume)
  and restarts into it. On every start the newest of the image's binary and the kept one runs, so a newer
  image still wins.

## SRT (D78)

MediaMTX listens for SRT on UDP 8890. Give an agent its **SRT URL** (what senders reach, e.g.
`srt://203.0.113.10:8890`), then:

- **Send in** -- add a stream of kind **SRT** in the TVs app and open its "SRT" links: the publish link
  (`streamid=publish:pub/{stream}:zc8:{token}`) goes into the encoder, OBS (Custom stream) or vMix. The
  token is valid for a year; issuing the agent a new signing key revokes it.
- **Read out** -- any stream on that agent gets a read link (`read:{path}:zc8:{token}`, 4 h) for OBS/vMix.

## Scaling

One gateway is one MediaMTX. WebRTC sessions are stateful UDP, so a gateway is never a replica set.
To scale out, add gateways. zc8 spreads cameras over each pool, or you pin a camera to the gateway
on its LAN. Capacity depends on cameras × viewers: MediaMTX doesn't transcode, it only forwards
packets, so a small VM handles dozens of 1080p cameras with a few viewers each. For a very large
audience on one camera, serve the HLS fallback through a CDN (planned, not built).

## Setting one up

Go to Administration > Integrations > **TV agents** (an org's own) or Platform > **TV agents** (shared)
and click Add. Fill in the URLs browsers use for WHEP and HLS, then copy the token. It is shown
once; "New token" replaces it.

| Where | How |
|---|---|
| Local development | `infra/docker`, profile `media`: `mediamtx`, `zctv-agent` (`network_mode: service:mediamtx`; if MediaMTX restarts, the agent exits after 30 s and Docker restarts it in the new namespace), `rtmp-ingest`. Token in `infra/docker/.env` (`ZCTV_TOKEN`), LAN address in `MEDIA_PUBLIC_HOSTS`. Host ports: 8889 WHEP, 8890 HLS (8888 is influxdb3-explorer's locally), 8189 UDP/TCP media, 8554 RTSP, 1935 RTMP; the edge also serves `/media/rtc` and `/media/hls`. |
| zc8 on one machine | `deploy/node`, profile `media`: the same three containers; WHEP/HLS through the edge (`{PUBLIC_URL}/media/rtc`, `/media/hls`, so they ride the site's HTTPS), 8189 UDP/TCP and 1935 published. |
| A host on a campus LAN | `gateway-compose.yaml` + `mediamtx.yml` (served at `/docs/files/media/`) + a `.env` (`ZC8_API_URL`, `ZCTV_TOKEN`, `MEDIA_PUBLIC_HOSTS`). The same three containers on host networking. Viewers must reach 8189 UDP/TCP (open it in the firewall, or use TURN), and 8889/8888 directly or through an edge. |
| Kubernetes | The Helm chart: one entry per gateway in `media.gateways` -- one pod with MediaMTX + agent + RTMP ingest, `Recreate`; a LoadBalancer (or `hostNetwork` on a node with `nodeSelector`) for 8189 and 1935, an Ingress for WHEP/HLS ([Video gateways](/docs/production/kubernetes/media/)). The token Secret is created by hand: `kubectl create secret generic media-<gw>-token --from-literal=token=…`. |

**WebRTC media address.** The browser must reach UDP (or TCP) 8189 at an address listed in
MediaMTX's `MTX_WEBRTCADDITIONALHOSTS`: the host's public IP or DNS name, or the LoadBalancer IP.
Viewers behind strict NATs or firewalls also need a TURN server. Set it in the gateway's ICE
servers in zc8, or `MEDIA_ICE_SERVERS` as the platform default.

## Pushing cameras

Cameras that push (a phone, an ESP32-CAM, an encoder with RTSP/WHIP publish) publish to
`pub/{name}` on a gateway with a publish token (`publishToken` in gateways.ts). A camera record can
then pull `rtsp://127.0.0.1:8554/pub/{name}`: MediaMTX reads itself, and the agent allows loopback
reads of `pub/*`. The end-to-end test on 2026-11-17 used this path: a headless Chrome fake camera
over WHIP, played in the Cameras app over WebRTC. Still to build: an endpoint and UI that issue
publish tokens per camera.
