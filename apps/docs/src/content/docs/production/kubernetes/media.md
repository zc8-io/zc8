---
title: TV agents (video gateways)
description: MediaMTX + zctv-agent for cameras and drones (WebRTC, LL-HLS), and RTMP ingest for DJI apps.
---

A **video gateway** is MediaMTX plus zc8's `zctv-agent` sidecar. Cameras (RTSP, pulled or pushed) and
drones (RTMP) go in; browsers watch over WebRTC (WHEP), falling back to LL-HLS. The API never talks to
MediaMTX: the agent long-polls the API for its camera paths and signing key, and answers MediaMTX's
authentication hook. Tested with **MediaMTX 1.21.3**.

## The same gateway everywhere

A gateway is always the same three containers sharing one network: **MediaMTX**, zc8's **zctv-agent**,
and the **RTMP ingest** for DJI apps. They use one `mediamtx.yml` (source: `infra/mediamtx/`; a test in
`services/zctv-agent` fails if a copy drifts).

| Where | How | Browsers reach WHEP/HLS at |
|---|---|---|
| Local development | `infra/docker`, profile `media` | `http://localhost:8889` / `:8890`, or the edge at `/media/rtc`, `/media/hls` |
| zc8 on one machine | `deploy/node`, profile `media` ([Docker Compose](/docs/production/docker-compose/#cameras-video-gateway)) | the edge: `https://<your-zc8>/media/rtc`, `/media/hls` |
| A host next to the cameras | `gateway-compose.yaml` below (host network) | its own names, or an edge in front |
| Kubernetes | the chart's `media.gateways` (below) | an Ingress per gateway (`whepHost`, `hlsHost`) |

## On a host next to the cameras

For cameras on a building's or remote campus's network: a small machine there pulls each camera once over
the LAN. It only dials out to zc8, so it works behind NAT. Viewers must reach its 8889, 8888 and 8189.

```bash
curl -fsSO "$DOCS/files/media/gateway-compose.yaml"
curl -fsSO "$DOCS/files/media/mediamtx.yml"
# .env: ZC8_API_URL, ZCTV_TOKEN, MEDIA_PUBLIC_HOSTS, ZC8_REGISTRY, ZC8_VERSION (see the file's header)
docker compose -f gateway-compose.yaml up -d
```

```yaml file=media/gateway-compose.yaml
```

## On Kubernetes

Each entry in the chart's `media.gateways` renders a MediaMTX + zctv-agent Deployment (one replica,
`Recreate`: WebRTC is stateful UDP), a ClusterIP Service for WHEP/HLS behind the ingress, and a
LoadBalancer Service for WebRTC media (UDP/TCP 8189) and RTMP — or `hostNetwork: true` on bare metal
without a load balancer.

```yaml
media:
  mediamtxImage: bluenviron/mediamtx:1.21.3
  gateways:
    - name: k8s-a
      publicHosts: "203.0.113.10"          # the address browsers reach for UDP/TCP 8189
      loadBalancerIP: "203.0.113.10"
      whepHost: rtc-k8s-a.zc8.example.edu.br
      hlsHost: hls-k8s-a.zc8.example.edu.br
```

For each gateway:

1. In zc8, **Administration › Agents › TV agents › Add TV agent**, with the WHEP/HLS URLs above; copy the gateway token
   (shown once).
2. Store it: `read -rs T && kubectl -n zc8 create secret generic media-k8s-a-token --from-literal=token="$T"; unset T`
3. Add the entry to `media.gateways` and `helm upgrade`.

## Scaling: how many gateways, and where

A gateway never transcodes: it forwards packets. Its load is **bitrate in + bitrate out**, not the number
of cameras registered. Cameras are pulled **on demand**: a camera nobody is watching costs nothing. So
size a gateway by what is watched at the same time:

| | Typical value | Per gateway (2 vCPU, 1 Gbit/s) |
|---|---|---|
| A 1080p H.264 camera | 2–4 Mbit/s | — |
| Live cameras being watched (pulled) | in = cameras × bitrate | ~100 |
| Viewer sessions | out = viewers × bitrate | ~200 (≈ 600 Mbit/s at 3 Mbit/s) |

These are starting points, not measured limits. Each gateway reports its totals to Prometheus (the agent's
`/metrics`, without camera ids; PodMonitor `zc8-media`), shown in the *zc8 overview* dashboard's **Video
gateways** row: live cameras, viewers, traffic in and out. The alert `Zc8MediaGatewayBusy` fires above
about 600 Mbit/s out for 15 minutes, which is the moment to add a gateway.

**Where to put gateways:**

- **Next to the cameras** when they are on a site's LAN (a building, a remote campus). One gateway there
  pulls each camera once over the LAN, and only the viewers' streams cross the WAN. Pin the site's cameras
  to it (the camera's *Gateway* field). On Kubernetes, use a `nodeSelector` with `hostNetwork: true` on a
  node in that network. Otherwise run `infra/mediamtx/gateway-compose.yaml` on a small machine there.
- **In the cluster** for cameras reachable from anywhere, pushed cameras and drones. Add entries to
  `media.gateways`; zc8 spreads the organization's automatic cameras over them in proportion to each gateway's
  **capacity weight** (in its form: give a bigger pod a bigger weight). Adding a gateway moves only about its
  share of the cameras onto it. When one stops reporting (90 s), only its own cameras move to the others.
- **Per organization or shared**: a gateway created under an org's Integrations carries only that org's
  cameras; one created in the platform console is a shared pool, used when an org has none of its own.

A gateway is **never a replica set**: WebRTC sessions are stateful UDP tied to one pod, so each gateway is
its own Deployment with one replica and its own address. Scale *out* by adding entries, and *up* by
giving one more CPU/network (`resources` per entry).

## Camera formats

What a camera sends goes through unchanged, so the browser must be able to decode it:

| Camera sends | WebRTC (low delay) | LL-HLS (fallback) |
|---|---|---|
| H.264 over RTSP/RTSPS (most IP cameras) | every browser | every browser |
| H.265/HEVC | Safari; Chrome/Edge only with hardware support | Safari; Chrome/Edge with hardware support |
| MJPEG, or snapshots over HTTP | no | no |
| AAC audio | video plays, audio doesn't | plays |

Set cameras to **H.264** (main or high profile) on their sub-stream for live views, ideally 720p–1080p at
10–15 fps and 1–3 Mbit/s. Keep H.265 and 4K for recording on the camera or NVR. zc8 doesn't transcode yet:
a camera that can only send MJPEG or H.265 would need an ffmpeg step per path, which costs about one CPU core
per 1080p stream while someone watches.

Sources the gateway accepts: RTSP/RTSPS pulled (cameras, NVR channels), RTSP/WHIP pushed to `pub/*` with a
publish token (encoders, phones, ESP32-CAM), and RTMP from DJI apps through the ingest below.

## Things that matter for WebRTC

- **The address browsers get must be reachable**: `publicHosts` (MediaMTX's additional ICE hosts) must
  be the LAN or public IP clients reach, not a pod or loopback address. Safari refuses loopback
  candidates outright.
- **UDP 8189 open** from clients to that address; TCP 8189 is the fallback for restrictive networks.
- Without working WebRTC the player falls back to LL-HLS (a few seconds of delay) and keeps retrying
  WebRTC in the background.

## RTMP from DJI apps

DJI Fly (consumer drones such as the Mini series) and DJI Pilot 2 publish RTMP. DJI Fly sends audio before
the video header, which MediaMTX rejects, so RTMP goes to an **RTMP ingest** (nginx-rtmp + ffmpeg) that
waits for video and relays to MediaMTX over RTSP. The stream key is per aircraft, stable, and validated
by the API on publish. On one machine the ingest is the `rtmp-ingest` service (port 1935). On Kubernetes
the chart runs it in each gateway's pod (`media.rtmpIngest.enabled`, on by default; image `rtmp-ingest`
from `docker-bake.hcl`), and port 1935 is on the gateway's LoadBalancer. MediaMTX's own RTMP listener is
off, so the two never compete for the port.

## Sharing a live view

A camera can be shared as a public link with a QR code (`/v/{token}`, revocable). The link uses the
platform's public address, so set `PUBLIC_URL` before sharing outside the LAN.
