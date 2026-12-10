// Public share-link client (apps/api src/routes/shares.ts, DECISIONS.md D10/D11): the token in the
// URL is the only credential -- for the spec, initial data, and the live feed (NATS: sentinel creds
// + zp1_{token}, which services/nats-auth turns into "subscribe pub.{dashboard}.> only").
import { wsconnect, credsAuthenticator, tokenAuthenticator, type NatsConnection } from "@nats-io/nats-core";
import { API_URL } from "./api";
import type { SeriesPoint, Widget } from "./kiosk";

export type SharedDashboard = {
  kind: "dashboard";
  title: string;
  org: { name: string };
  dashboard: string;
  spec: { widgets: Widget[]; size?: import("./kiosk").DesignSize };
  sensors: { id: string; device: string; sensor_type: string }[];
};

// A Safety app lobby panel link (D76), served at the same /s/{token}.
export type SharedPanel = { kind: "safety"; system: "work" | "public"; org: { name: string } };

export async function fetchShare(token: string): Promise<SharedDashboard | SharedPanel | null> {
  const res = await fetch(`${API_URL}/api/shares/${token}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`share ${res.status}`);
  return res.json();
}

export async function fetchShareSeries(token: string, widget: number): Promise<SeriesPoint[]> {
  const res = await fetch(`${API_URL}/api/shares/${token}/series?widget=${widget}`);
  if (!res.ok) throw new Error(`share series ${res.status}`);
  return res.json();
}

type RtPoint = { device: string; sensor_type: string; value: number; timestamp: string };

// One NATS connection for the page; subscribe(widget, cb) maps each pushed point to its sensor id
// (via the share's device/sensor_type map). Returns null when live updates aren't available (the
// page then just refreshes periodically).
export async function connectShareFeed(token: string, share: SharedDashboard) {
  const res = await fetch(`${API_URL}/api/shares/${token}/nats`);
  if (!res.ok) return null;
  const info = (await res.json()) as { sentinelCreds: string; token: string; wsUrl: string };
  const nc: NatsConnection = await wsconnect({
    servers: info.wsUrl,
    authenticator: [credsAuthenticator(() => new TextEncoder().encode(info.sentinelCreds)), tokenAuthenticator(() => info.token)],
  });
  const sensorOf = new Map(share.sensors.map((s) => [`${s.device}|${s.sensor_type}`, s.id]));
  const decoder = new TextDecoder();
  return {
    subscribe(widget: number, onPoint: (p: SeriesPoint) => void) {
      const sub = nc.subscribe(`pub.${share.dashboard}.${widget}`);
      (async () => {
        for await (const m of sub) {
          try {
            const pt = JSON.parse(decoder.decode(m.data)) as RtPoint;
            const id = sensorOf.get(`${pt.device}|${pt.sensor_type}`);
            if (id) onPoint({ t: new Date(pt.timestamp).getTime(), sensor_id: id, sensor_type: pt.sensor_type, v: pt.value });
          } catch {
            /* malformed point: skip */
          }
        }
      })();
      return () => sub.unsubscribe();
    },
    close: () => nc.close(),
  };
}
