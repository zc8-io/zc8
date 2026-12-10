// Video device readings (D71): what a gateway's agent saw on the cameras/recorders it watches --
// {kind:"check", reachable} every minute, {kind:"event", text} for each event the device sent -- published
// as-is to ingest.{org}.{device} (provider "video"). The parser decodes them with the model's decoder
// (packages/go-parse/devices/intelbras), so last activity, live charts, alerts and InfluxDB see a camera like
// any device. apps/api only relays: it never interprets vendor event text.
import { createHash } from "node:crypto";
import { type TvAgent } from "../db/tv/agents";
import { jetstreamClient, natsAvailable } from "../lib/nats";
import { agentConfig } from "./agents";

const tok = (uuid: string) => uuid.replaceAll("-", "").toLowerCase();

// device id -> org id of every device a gateway watches (a camera, a recorder and its channels); 30 s cache.
const cache = new Map<string, { at: number; map: Map<string, string> }>();
export async function watchedDevices(g: TvAgent) {
  const hit = cache.get(g.id);
  if (hit && Date.now() - hit.at < 30_000) return hit.map;
  const map = new Map<string, string>();
  for (const w of (await agentConfig(g)).watch) {
    map.set(w.device, w.org);
    for (const ch of w.channels) map.set(ch.device, w.org);
  }
  cache.set(g.id, { at: Date.now(), map });
  return map;
}

let warned = false;
export async function publishVideoReading(orgId: string, deviceId: string, at: Date, data: Record<string, unknown>) {
  if (!natsAvailable()) {
    if (!warned) console.warn("[media] video readings dropped: NATS isn't configured (Settings > NATS)");
    warned = true;
    return false;
  }
  const org = tok(orgId);
  const device = tok(deviceId);
  const raw = Buffer.from(JSON.stringify(data));
  const ts = at.toISOString();
  const eventId = `${device}-${createHash("sha256").update(`${device}|${ts}|`).update(raw).digest("hex").slice(0, 16)}`;
  const env = { event_id: eventId, org, device, provider: "video", raw: raw.toString("base64"), timestamp: ts };
  try {
    const js = await jetstreamClient();
    await js.publish(`ingest.${org}.${device}`, JSON.stringify(env), { msgID: eventId });
    return true;
  } catch (err) {
    console.warn(`[media] video reading for ${deviceId}: ${(err as Error).message}`);
    return false;
  }
}

// One batch of an agent's readings (HTTPS POST /api/tv/agent/readings or NATS zctv.{gw}.rd): only the
// devices this gateway is told to watch -- a leaked token can't write other devices' data.
export type ReadingItem = { device: string; at?: string; data: Record<string, unknown> };
export async function acceptReadings(g: TvAgent, items: ReadingItem[]) {
  const allowed = await watchedDevices(g);
  let published = 0;
  let refused = 0;
  for (const it of items.slice(0, 500)) {
    const org = typeof it?.device === "string" ? allowed.get(it.device) : undefined;
    const at = it?.at ? new Date(it.at) : new Date();
    if (!org || !it.data || typeof it.data !== "object" || Number.isNaN(at.getTime())) {
      refused++;
      continue;
    }
    if (await publishVideoReading(org, it.device, at, it.data)) published++;
  }
  return { published, refused };
}
