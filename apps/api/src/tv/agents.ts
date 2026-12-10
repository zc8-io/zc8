// Camera streaming through video gateways (DECISIONS.md D32, revised). An RTSP camera (security.cameras
// kind "rtsp") becomes the MediaMTX path `cam/{camera id, 32 hex}` on one gateway, pulled on demand
// (only while someone watches, RTSP over TCP); browsers play it as WebRTC (WHEP) or LL-HLS.
//
//   which gateway   the stream's pinned agent (tv.streams.agent_id), else -- automatic -- one of its org's
//                   own enabled gateways, else a shared (platform) one; among several, weighted rendezvous
//                   hashing over the camera id picks (a gateway's share follows its weight; adding or
//                   losing one moves only the cameras it gains or had), preferring gateways whose agent
//                   checked in recently (failover)
//   configuration   each gateway's zctv-agent asks POST /api/tv/agent/sync (routes/media.ts) for
//                   its paths and signing key, long-polling; a camera change wakes it (syncSoon)
//   who may watch   apps/api checks the viewer's rights, then mints a play token for that path signed
//                   with that gateway's key; MediaMTX asks the agent (its auth hook, local), which checks
//                   the token -- no call back to apps/api per viewer, and a leaked key only opens the
//                   paths of its own gateway
//
// Env: MEDIA_ICE_SERVERS (default RTCIceServer[] for viewers: STUN/TURN), used when a gateway has none.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { ownerDb } from "../db/client";
import { streams, tvEndpoints } from "../db/tv/schema";
import { deviceModels, devices, type ModelVideo } from "../db/schema";
import { aircraft } from "../db/drones/schema";
import { AIRCRAFT_LINK } from "@zc8/types";
import { tvAgents, type TvAgent } from "../db/tv/agents";
import { decryptSecret, encryptSecret } from "../lib/secrets";
import { busPublish, busSubscribe } from "../lib/bus";
import { setting } from "../settings/store";

const PREFIX = "cam/";
export const TOKEN_TTL_S = 4 * 3600; // a WebRTC session is checked once, at start; HLS asks again per playlist
export const ONLINE_MS = 90_000; // an agent long-polls every ~25 s
export const pathFor = (cameraId: string) => `${PREFIX}${cameraId.replaceAll("-", "").toLowerCase()}`;
// Cameras that push (a drone's live video, D54) publish to pub/{camera}: MediaMTX's publisher paths.
export const pushPathFor = (cameraId: string) => `pub/${cameraId.replaceAll("-", "").toLowerCase()}`;

// ------------------------------------------------------------------ tokens
// `{exp}.{base64url hmac(key, scope + path + "." + exp)}` -- bound to one path and one action, expires.
// Same format in services/zctv-agent (Go), which verifies them.
const b64url = (b: Buffer) => b.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const sign = (key: Buffer, scope: "" | "publish:", path: string, exp: number) => b64url(createHmac("sha256", key).update(`${scope}${path}.${exp}`).digest());

export function playToken(key: Buffer, path: string, ttlS = TOKEN_TTL_S, now = Date.now()) {
  const exp = Math.floor(now / 1000) + ttlS;
  return `${exp}.${sign(key, "", path, exp)}`;
}
// For cameras that push (RTSP/WHIP publish to `pub/{...}`), e.g. a phone or an ESP32-CAM.
export function publishToken(key: Buffer, path: string, ttlS = 24 * 3600, now = Date.now()) {
  const exp = Math.floor(now / 1000) + ttlS;
  return `${exp}.${sign(key, "publish:", path, exp)}`;
}
export function verifyToken(key: Buffer, token: string, path: string, scope: "" | "publish:" = "", now = Date.now()): boolean {
  const m = /^(\d{9,12})\.([A-Za-z0-9_-]{43})$/.exec(token);
  if (!m) return false;
  const exp = Number(m[1]);
  if (exp * 1000 < now) return false;
  const want = Buffer.from(sign(key, scope, path, exp));
  const got = Buffer.from(m[2]!);
  return want.length === got.length && timingSafeEqual(want, got);
}

// ------------------------------------------------------------------ gateway credentials
export const newSigningKey = () => encryptSecret(randomBytes(32).toString("base64"));
export const signingKey = (g: Pick<TvAgent, "signingKeyEnc">) => Buffer.from(decryptSecret(g.signingKeyEnc), "base64");

// ztv1_{gateway id, 32 hex}_{secret}: returns the token (shown once) and what's stored.
export function newAgentToken(agentId: string) {
  const secret = randomBytes(24).toString("base64url");
  return { token: `ztv1_${agentId.replaceAll("-", "")}_${secret}`, hash: createHash("sha256").update(secret).digest("hex") };
}
export function parseAgentToken(token: string): { agentId: string; secretHash: string } | null {
  const m = /^ztv1_([0-9a-f]{32})_([A-Za-z0-9_-]{20,64})$/.exec(token);
  if (!m) return null;
  const h = m[1]!;
  return { agentId: `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`, secretHash: createHash("sha256").update(m[2]!).digest("hex") };
}
export const sameHash = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

// ------------------------------------------------------------------ assignment
type Cam = { id: string; organizationId: string; agentId: string | null };
type Gw = Pick<TvAgent, "id" | "organizationId" | "enabled" | "lastSeenAt"> & { weight?: number };

function hash32(s: string) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  // murmur3 finalizer: FNV alone leaves similar inputs (uuids differing in a few digits) correlated
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

// Weighted rendezvous (highest random weight) score of a camera on a gateway: every camera ranks every
// gateway independently, so adding a gateway takes over only the cameras it now wins (about its share),
// and removing one moves only its own cameras. weight / -ln(u) gives each gateway a share proportional to
// its weight.
export function hrwScore(cameraId: string, g: Pick<Gw, "id" | "weight">) {
  const u = (hash32(`${cameraId}|${g.id}`) + 0.5) / 4294967296;
  return Math.max(1, g.weight ?? 1) / -Math.log(u);
}

// The gateway that carries a camera, or null (none usable). Pure: tested in test/media.test.ts.
export function assign(cam: Cam, all: Gw[], now = Date.now()): string | null {
  const usable = all.filter((g) => g.enabled && (g.organizationId === null || g.organizationId === cam.organizationId));
  if (cam.agentId) return usable.some((g) => g.id === cam.agentId) ? cam.agentId : null;
  const online = (g: Gw) => !!g.lastSeenAt && now - g.lastSeenAt.getTime() < ONLINE_MS;
  for (const pool of [usable.filter((g) => g.organizationId === cam.organizationId), usable.filter((g) => g.organizationId === null)]) {
    if (!pool.length) continue;
    const up = pool.filter(online);
    let best: Gw | null = null;
    let bestScore = -1;
    for (const g of up.length ? up : pool) {
      const sc = hrwScore(cam.id, g);
      if (sc > bestScore || (sc === bestScore && best && g.id < best.id)) [best, bestScore] = [g, sc];
    }
    return best!.id;
  }
  return null;
}

async function allGateways() {
  // Gateways and cameras of every org: assignment is platform-wide by design (shared gateways).
  return ownerDb.select().from(tvAgents);
}

// What one gateway must serve: its cameras' paths with their (decrypted) sources.
// ------------------------------------------------------------------ DJI Fly (D65)
// DJI Fly takes one plain RTMP address and mangles anything after a "?" -- so a DJI Fly aircraft's
// stream key carries no query: pub/{camera}-{key}, key = the first 32 hex of hmac(gateway key,
// "rtmp:"+camera). Stateless and without expiry (rotate the gateway's key to revoke it). Viewers play
// cam/{camera}, which the gateway relays from that pub path (MediaMTX reading itself), so the key
// never reaches a browser.
const RTMP_MODELS = Object.entries(AIRCRAFT_LINK).filter(([, l]) => l === "rtmp").map(([m]) => m);
export const rtmpStreamKey = (key: Buffer, cameraId: string) => {
  const cam = cameraId.replaceAll("-", "").toLowerCase();
  return `${cam}-${createHmac("sha256", key).update(`rtmp:${cam}`).digest("hex").slice(0, 32)}`;
};
async function rtmpCameraIds(ids?: string[]) {
  const rows = await ownerDb
    .select({ id: aircraft.cameraId })
    .from(aircraft)
    .where(and(inArray(aircraft.model, RTMP_MODELS), ...(ids ? [inArray(aircraft.cameraId, ids)] : [])));
  return new Set(rows.map((r) => r.id).filter((x): x is string => !!x));
}
export async function streamAddress(cameraId: string) {
  const [cam] = await ownerDb.select({ id: streams.id, organizationId: streams.organizationId, agentId: streams.agentId }).from(streams).where(eq(streams.id, cameraId));
  if (!cam) return null;
  const g = pushGateway(cam, await allGateways());
  if (!g) return null;
  const server = `${g.rtmpUrl!.replace(/\/$/, "")}/pub`;
  const key = rtmpStreamKey(signingKey(g), cam.id);
  return { gateway: g.name, server, key, url: `${server}/${key}` };
}

// The address a share link (D66) should use: the platform's public web address; when that is a
// loopback one (local development: http://localhost:3000), the camera gateway's own host instead --
// the address phones on the network already reach for the video -- so the link and its QR code work
// from another device.
export async function shareBaseUrl(cameraId: string, web: string) {
  const u = new URL(web);
  if (!["localhost", "127.0.0.1", "[::1]", "::1"].includes(u.hostname)) return web.replace(/\/$/, "");
  const [cam] = await ownerDb.select({ id: streams.id, organizationId: streams.organizationId, agentId: streams.agentId, kind: streams.kind }).from(streams).where(eq(streams.id, cameraId));
  if (!cam) return web.replace(/\/$/, "");
  const all = await allGateways();
  const g = cam.kind === "drone" ? pushGateway(cam, all) : cam.kind === "srt" ? srtGateway(cam, all) : all.find((x) => x.id === assign(cam, all));
  try {
    const host = g ? new URL(g.webrtcUrl).hostname : null;
    if (host && !["localhost", "127.0.0.1"].includes(host)) u.hostname = host;
  } catch {
    /* gateway URL unparsable: keep the configured address */
  }
  return u.toString().replace(/\/$/, "");
}

// The RTMP ingest in front of a gateway (infra/rtmp-ingest, D66) asks before taking a stream:
//   pub/{camera}-{key}      a DJI Fly stream key (rtmpStreamKey)
//   pub/{camera}?token=...  a DJI Pilot 2 push (publish token, pushInfo)
// Allowed only for an enabled drone camera of that gateway.
export async function mayPublishRtmp(name: string, token: string | undefined) {
  const keyed = /^([0-9a-f]{32})-([0-9a-f]{32})$/.exec(name);
  const plain = /^([0-9a-f]{32})$/.exec(name);
  const hex = (keyed ?? plain)?.[1];
  if (!hex) return false;
  const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  const [cam] = await ownerDb.select({ id: streams.id, organizationId: streams.organizationId, agentId: streams.agentId, kind: streams.kind, enabled: streams.enabled }).from(streams).where(eq(streams.id, id));
  if (!cam || !cam.enabled || cam.kind !== "drone") return false;
  const g = pushGateway(cam, await allGateways());
  if (!g) return false;
  const key = signingKey(g);
  if (keyed) {
    const want = Buffer.from(rtmpStreamKey(key, cam.id));
    const got = Buffer.from(name);
    return want.length === got.length && timingSafeEqual(want, got);
  }
  return !!token && verifyToken(key, token, `pub/${hex}`, "publish:");
}

export async function agentConfig(g: TvAgent) {
  const all = await allGateways();
  const rows = await ownerDb
    .select({ id: streams.id, organizationId: streams.organizationId, agentId: streams.agentId, sourceEnc: streams.sourceEnc })
    .from(streams)
    .where(and(eq(streams.kind, "rtsp"), eq(streams.enabled, true)));
  const paths: { name: string; source: string; sourceOnDemand: true; rtspTransport: "tcp" }[] = [];
  for (const r of rows) {
    if (!r.sourceEnc || assign(r, all) !== g.id) continue;
    try {
      paths.push({ name: pathFor(r.id), source: decryptSecret(r.sourceEnc), sourceOnDemand: true, rtspTransport: "tcp" });
    } catch (err) {
      console.error(`[media] camera ${r.id}: can't decrypt its source:`, (err as Error).message);
    }
  }
  // DJI Fly aircraft: cam/{camera} relays the stream DJI Fly pushes to pub/{camera}-{key}.
  const drones = await ownerDb
    .select({ id: streams.id, organizationId: streams.organizationId, agentId: streams.agentId })
    .from(streams)
    .where(and(eq(streams.kind, "drone"), eq(streams.enabled, true)));
  const rtmpCams = drones.length ? await rtmpCameraIds(drones.map((d) => d.id)) : new Set<string>();
  for (const d of drones) {
    if (!rtmpCams.has(d.id) || pushGateway(d, all)?.id !== g.id) continue;
    paths.push({ name: pathFor(d.id), source: `rtsp://127.0.0.1:8554/pub/${rtmpStreamKey(signingKey(g), d.id)}`, sourceOnDemand: true, rtspTransport: "tcp" });
  }
  paths.sort((a, b) => a.name.localeCompare(b.name));
  const watch = await videoWatch(rows.filter((r) => r.sourceEnc && assign(r, all) === g.id).map((r) => r.id));
  const key = decryptSecret(g.signingKeyEnc);
  const publicHosts = g.publicHosts ?? [];
  const mediamtx = g.mediamtx ?? {};
  const etag = createHash("sha256").update(JSON.stringify({ paths, key, watch, publicHosts, mediamtx })).digest("base64url").slice(0, 27);
  return { gatewayId: g.id, signingKey: key, paths, etag, watch, publicHosts, mediamtx };
}

// ------------------------------------------------------------------ watching video devices (D71)
// What the gateway's agent checks for the camera/recorder devices whose streams it carries: one entry per
// device with a connection (a camera, or a recorder for all its channels) -- is it reachable (RTSP answer,
// every minute), and its event stream (profile "dahua": /cgi-bin/eventManager.cgi attach). The agent sends
// what it sees to POST /api/tv/agent/readings, which publishes it to ingest.{org}.{device} (provider
// "video") for the parser's decoder. Older agents ignore the field.
export type WatchEntry = { device: string; org: string; profile: string; host: string; rtspPort: number; httpPort: number; username: string | null; password: string | null; events: boolean; channels: { device: string; channel: number }[] };
async function videoWatch(cameraIds: string[]): Promise<WatchEntry[]> {
  if (!cameraIds.length) return [];
  const cams = await ownerDb.select({ deviceId: streams.deviceId }).from(streams).where(inArray(streams.id, cameraIds));
  const devIds = [...new Set(cams.map((c) => c.deviceId).filter((d): d is string => !!d))];
  if (!devIds.length) return [];
  const devs = await ownerDb.select({ id: devices.id, org: devices.organization_id, parent: devices.parent_device_id, channel: devices.channel, model: devices.device_model }).from(devices).where(inArray(devices.id, devIds));
  const endpointIds = [...new Set(devs.map((d) => d.parent ?? d.id))];
  const eps = await ownerDb.select().from(tvEndpoints).where(inArray(tvEndpoints.deviceId, endpointIds));
  const epDevs = await ownerDb.select({ id: devices.id, model: devices.device_model }).from(devices).where(inArray(devices.id, endpointIds));
  const models = await ownerDb.select({ code: deviceModels.code, video: deviceModels.video }).from(deviceModels).where(inArray(deviceModels.code, [...new Set(epDevs.map((d) => d.model))]));
  const out: WatchEntry[] = [];
  for (const ep of eps) {
    const v = models.find((m) => m.code === epDevs.find((d) => d.id === ep.deviceId)?.model)?.video as ModelVideo | null | undefined;
    if (!v) continue;
    let password: string | null = null;
    try {
      password = ep.passwordEnc ? decryptSecret(ep.passwordEnc) : null;
    } catch (err) {
      console.error(`[media] video device ${ep.deviceId}: can't decrypt its password:`, (err as Error).message);
      continue;
    }
    const channels = devs.filter((d) => (d.parent ?? d.id) === ep.deviceId).map((d) => ({ device: d.id, channel: d.channel ?? 1 }));
    out.push({ device: ep.deviceId, org: ep.organizationId, profile: v.profile, host: ep.host, rtspPort: ep.rtspPort, httpPort: ep.httpPort, username: ep.username, password, events: !!v.events?.length, channels: channels.sort((a, b) => a.channel - b.channel) });
  }
  return out.sort((a, b) => a.device.localeCompare(b.device));
}

// Is streaming possible for this org at all (any usable gateway)?
export async function tvConfigured(orgId: string) {
  const all = await allGateways();
  return all.some((g) => g.enabled && (g.organizationId === null || g.organizationId === orgId));
}

// What a browser needs to play one camera: WHEP endpoint, HLS playlist, ICE servers -- or null when no
// gateway carries it. The token rides in the query string (MediaMTX hands the query to the auth hook).
export async function playInfo(cameraId: string) {
  const [cam] = await ownerDb.select({ id: streams.id, organizationId: streams.organizationId, agentId: streams.agentId, kind: streams.kind }).from(streams).where(eq(streams.id, cameraId));
  if (!cam) return null;
  const all = await allGateways();
  const g = cam.kind === "drone" ? pushGateway(cam, all) : cam.kind === "srt" ? srtGateway(cam, all) : all.find((x) => x.id === assign(cam, all));
  if (!g) return null;
  const path = await playPath(cam);
  const q = `?token=${encodeURIComponent(playToken(signingKey(g), path))}`;
  let iceServers: unknown[] = g.iceServers ?? [];
  if (!g.iceServers) {
    try {
      iceServers = JSON.parse(setting("media.iceServers") ?? "[]");
    } catch {
      /* bad JSON: host candidates only */
    }
  }
  return {
    gateway: g.name,
    whep: `${g.webrtcUrl.replace(/\/$/, "")}/${path}/whep${q}`,
    hls: g.hlsUrl ? `${g.hlsUrl.replace(/\/$/, "")}/${path}/index.m3u8${q}` : null,
    iceServers,
    expiresAt: new Date(Date.now() + TOKEN_TTL_S * 1000),
  };
}

// D90: play links for an external app or an AI pipeline -- one stream, read-only, a short token (default 10 min;
// the SDK asks again before it expires): WebRTC (WHEP) and HLS for browsers, RTSP for the local network (token as
// the password, user "zc8") and SRT across the internet (token in the streamid). Links the gateway lacks are null.
export async function externalPlay(cameraId: string, ttlS = 600) {
  const [cam] = await ownerDb.select({ id: streams.id, organizationId: streams.organizationId, agentId: streams.agentId, kind: streams.kind }).from(streams).where(eq(streams.id, cameraId));
  if (!cam) return null;
  const all = await allGateways();
  const g = cam.kind === "drone" ? pushGateway(cam, all) : cam.kind === "srt" ? srtGateway(cam, all) : all.find((x) => x.id === assign(cam, all));
  if (!g) return null;
  const path = await playPath(cam);
  const token = playToken(signingKey(g), path, ttlS);
  const q = `?token=${encodeURIComponent(token)}`;
  const rtsp = g.rtspUrl ? g.rtspUrl.replace(/^(rtsps?:\/\/)/, `$1zc8:${encodeURIComponent(token)}@`).replace(/\/$/, "") + `/${path}` : null;
  const srt = g.srtUrl ? `${g.srtUrl.replace(/\/$/, "")}?streamid=read:${path}:zc8:${token}` : null;
  let iceServers: unknown[] = g.iceServers ?? [];
  if (!g.iceServers) {
    try {
      iceServers = JSON.parse(setting("media.iceServers") ?? "[]");
    } catch {
      /* host candidates only */
    }
  }
  return {
    whep: `${g.webrtcUrl.replace(/\/$/, "")}/${path}/whep${q}`,
    hls: g.hlsUrl ? `${g.hlsUrl.replace(/\/$/, "")}/${path}/index.m3u8${q}` : null,
    rtsp,
    srt,
    iceServers,
    expiresAt: Date.now() + ttlS * 1000,
  };
}

// The MediaMTX path a stream plays from: cam/{id} (pulled RTSP; a DJI Fly aircraft's relay), or pub/{id}
// where it is pushed (DJI Pilot 2 over RTMP, an SRT sender -- D78).
async function playPath(cam: { id: string; kind: string }) {
  if (cam.kind === "srt") return pushPathFor(cam.id);
  const viaRelay = cam.kind === "drone" && (await rtmpCameraIds([cam.id])).has(cam.id);
  return cam.kind === "drone" && !viaRelay ? pushPathFor(cam.id) : pathFor(cam.id);
}

// ------------------------------------------------------------------ SRT (D78)
// An SRT sender publishes to a ZCTV agent that has an SRT address (srt_url): its pinned one, else the same
// choice as assign() among those that have one. Any stream on an agent with SRT can also be read over SRT.
function srtGateway(cam: Cam, all: TvAgent[]) {
  const withSrt = all.filter((g) => g.srtUrl);
  const gid = assign(cam, withSrt);
  return withSrt.find((g) => g.id === gid);
}

// SRT links for one stream: `publish` (kind "srt" only; the token lasts `publishTtlS`, an encoder runs for
// months) and `read` (any gateway-carried stream whose agent has SRT; a play token, 4 h). The token rides as
// the streamid's password: srt://host:8890?streamid={action}:{path}:zc8:{token}.
export async function srtLinks(cameraId: string, publishTtlS = 365 * 24 * 3600) {
  const [cam] = await ownerDb.select({ id: streams.id, organizationId: streams.organizationId, agentId: streams.agentId, kind: streams.kind }).from(streams).where(eq(streams.id, cameraId));
  if (!cam) return null;
  const all = await allGateways();
  const g = cam.kind === "srt" ? srtGateway(cam, all) : cam.kind === "drone" ? pushGateway(cam, all) : all.find((x) => x.id === assign(cam, all));
  if (!g?.srtUrl) return { gateway: g?.name ?? null, publish: null, read: null };
  const key = signingKey(g);
  const base = g.srtUrl.replace(/\/$/, "");
  const path = await playPath(cam);
  const link = (action: string, p: string, token: string) => `${base}?streamid=${action}:${p}:zc8:${token}`;
  return {
    gateway: g.name,
    publish: cam.kind === "srt" ? link("publish", pushPathFor(cam.id), publishToken(key, pushPathFor(cam.id), publishTtlS)) : null,
    read: link("read", path, playToken(key, path)),
  };
}

// ------------------------------------------------------------------ pushing cameras (D54)
// A drone's video goes to a gateway with an RTMP listener the controller can reach (rtmp_url): the
// camera's pinned one, else the same choice as assign() among those that have one.
function pushGateway(cam: Cam, all: TvAgent[]) {
  const withRtmp = all.filter((g) => g.rtmpUrl);
  const gid = assign(cam, withRtmp);
  return withRtmp.find((g) => g.id === gid);
}

// Where a pushing camera publishes: rtmp://{gateway}/pub/{camera}?token={publish token} -- or null when
// no gateway takes RTMP. The token is bound to that path and lasts `ttlS` (a flight and then some).
export async function pushInfo(cameraId: string, ttlS = 12 * 3600) {
  const [cam] = await ownerDb.select({ id: streams.id, organizationId: streams.organizationId, agentId: streams.agentId }).from(streams).where(eq(streams.id, cameraId));
  if (!cam) return null;
  const g = pushGateway(cam, await allGateways());
  if (!g) return null;
  const path = pushPathFor(cam.id);
  return { gateway: g.name, url: `${g.rtmpUrl!.replace(/\/$/, "")}/${path}?token=${encodeURIComponent(publishToken(signingKey(g), path, ttlS))}` };
}

// ------------------------------------------------------------------ change notification
// Agents long-poll; a camera or gateway change wakes the ones waiting on every replica (the replica
// bus, D48 -- an agent's poll may be held by any of them).
const waiters = new Set<() => void>();
export function syncSoon() {
  busPublish("media.sync");
  // agents on NATS (D74) get their config pushed; this replica made the change, so it pushes once
  void import("./agent").then((m) => m.pushAllAgentConfigs());
}
busSubscribe("media.sync", () => {
  for (const w of [...waiters]) w();
});
export function waitForChange(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      waiters.delete(done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    waiters.add(done);
  });
}

// "rtsp://user:pass@host:554/stream" -> "rtsp://host:554/stream" (what the UI may show).
export function withoutCredentials(url: string) {
  try {
    const u = new URL(url);
    u.username = "";
    u.password = "";
    return u.toString();
  } catch {
    return url.replace(/\/\/[^@/]*@/, "//");
  }
}
