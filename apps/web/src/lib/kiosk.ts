// TV-side client for the displays app (apps/api src/routes/displays.ts). The display token lives
// in this TV browser's localStorage -- a per-device convenience: if storage is unavailable or
// cleared, the TV simply pairs again (no data is lost; the admin re-pairs it).
import { wsconnect, credsAuthenticator, tokenAuthenticator } from "@nats-io/nats-core";
import { API_URL } from "./api";

const KEY = "zc8.displayToken";

// The display agent (tools/kiozc-agent, DECISIONS.md D34) opens /d#token=zk1_... so the page
// and the agent share the token it paired with. Fragments never reach a server; it's taken once,
// stored like a normal pairing, and removed from the address bar.
export function adoptFragmentToken(): string | null {
  try {
    const m = /^#token=((?:zk1|zdp1)_[0-9a-f]{32}_[0-9a-zA-Z]+)$/.exec(window.location.hash);
    if (!m) return null;
    localStorage.setItem(KEY, m[1]!);
    history.replaceState(null, "", window.location.pathname + window.location.search);
    return m[1]!;
  } catch {
    return null;
  }
}

export function loadPlayerToken(): string | null {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null;
  }
}

export function savePlayerToken(token: string | null) {
  try {
    if (token) localStorage.setItem(KEY, token);
    else localStorage.removeItem(KEY);
  } catch {
    /* storage unavailable: the TV re-pairs after a reload */
  }
}

export type Widget =
  | { type: "series"; title: string; sensorIds: string[]; minutes: number }
  | { type: "text"; title?: string; body: string }
  // Energy summary of one team's meters (teamId) or the whole org (D35).
  | { type: "energy"; title: string; teamId?: string | null };

// The screen a dashboard is designed for (apps/api src/displays/spec.ts): laid out on a canvas of
// this size and scaled to the real screen. Absent = fill the screen as is.
export type DesignSize = "lg" | "xl" | "2xl";
export const DESIGN_SIZES: DesignSize[] = ["lg", "xl", "2xl"];
export const DESIGN_PX: Record<DesignSize, [number, number]> = { lg: [1024, 576], xl: [1280, 720], "2xl": [1536, 864] };
export type DashboardSpec = { widgets: Widget[]; size?: DesignSize };

export type PlayerMe = {
  display: { id: string; name: string };
  // D72: while set, show this URL instead of the playlist
  takeover?: string | null;
  org: { slug: string; name: string };
  screen: { id: string; name: string; orientation: "landscape" | "portrait"; rotation: 0 | 90 | 180 | 270; aspect: [number, number] } | null;
  // a dashboard, or an app page the player renders itself (D76: "safety/work" | "safety/public")
  playlist: ({ dashboard: { id: string; title: string; spec: DashboardSpec }; page?: undefined; duration_sec: number } | { page: string; dashboard?: undefined; duration_sec: number })[];
};

export type Pairing = { id: string; code: string; secret: string; expires_at: string };

// The display agent pairs itself (it reports the PC's monitors) and opens /d#pair={code}: the page
// only shows that code and its QR, the agent picks the token up (tools/kiozc-agent, D49).
export function agentPairingCode(): string | null {
  const m = /^#pair=(\d{6})$/.exec(typeof window === "undefined" ? "" : window.location.hash);
  return m ? m[1]! : null;
}

// What the QR on a pairing screen opens on a phone: zc8, signed in, ready to pair this code.
export const pairUrl = (code: string) => `${window.location.origin}/pair/${code}`;

export async function startPairing(): Promise<Pairing> {
  const res = await fetch(`${API_URL}/api/kiosk/pairings`, { method: "POST" });
  if (!res.ok) throw new Error(`pairing ${res.status}`);
  return res.json();
}

// null = still waiting; throws when expired/unknown (start again).
export async function pollPairing(p: Pairing): Promise<string | null> {
  const res = await fetch(`${API_URL}/api/kiosk/pairings/${p.id}`, { headers: { "X-Pairing-Secret": p.secret } });
  if (res.status === 410 || res.status === 404) throw new Error("expired");
  if (!res.ok) return null;
  const body = (await res.json()) as { status: string; token?: string };
  return body.status === "paired" && body.token ? body.token : null;
}

// null = the token was revoked (display removed): back to pairing.
// screen: which of the player's screens this page is (/d/{screen}); none = its first screen.
export async function fetchMe(token: string, screen?: string): Promise<PlayerMe | null> {
  const res = await fetch(`${API_URL}/api/kiosk/me${screen ? `?screen=${encodeURIComponent(screen)}` : ""}`, { headers: { Authorization: `Bearer ${token}` } });
  if (res.status === 401) return null;
  if (!res.ok) throw new Error(`me ${res.status}`);
  return res.json();
}

// GET /api/kiosk/me/energy -- the energy widget's numbers (apps/api routes/displays.ts).
export type PlayerEnergy = {
  updatedAt: string;
  currency: string;
  contractedDemandKw: number | null;
  meters: number;
  status: { online: boolean; lastReadingAt: string | null };
  now: { powerKw: number | null; demandKw: number | null; todayKwh: number; pf: number | null; costToday: number | null };
  daily: { day: string; kwh: number; prevKwh: number | null }[];
  demand: { today: { t: number; kw: number }[]; monthMaxKw: number | null };
  month: { kwh: number; projectedKwh: number | null; cost: number | null };
};

export async function fetchPlayerEnergy(token: string, teamId: string | null | undefined): Promise<PlayerEnergy> {
  const res = await fetch(`${API_URL}/api/kiosk/me/energy?team=${teamId ?? "org"}`, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`energy ${res.status}`);
  return res.json();
}

export type SeriesPoint = { t: number; sensor_id: string; sensor_type: string; v: number | null };

// D97: live points for a paired player's pages. The page logs in to NATS with its own zk1_ token (the sentinel
// creds carry nothing); services/nats-auth grants pub.{dashboard}.> for the dashboards its screens show, read at
// login -- so the page reconnects when what it shows changes (see Player). null = no live feed (old zdp1_
// tokens, NATS not configured): the widgets then reload every minute as before.
export type PlayerFeed = { subscribe(dashboard: string, widget: number, onPoint: (p: SeriesPoint) => void): () => void; close(): void };

export async function connectPlayerFeed(token: string): Promise<PlayerFeed | null> {
  if (!token.startsWith("zk1_")) return null;
  const res = await fetch(`${API_URL}/api/kiosk/me/live`, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) return null;
  const info = (await res.json()) as { sentinelCreds: string; wsUrl: string; sensors: { id: string; device: string; sensor_type: string }[] };
  const nc = await wsconnect({
    servers: info.wsUrl,
    authenticator: [credsAuthenticator(() => new TextEncoder().encode(info.sentinelCreds)), tokenAuthenticator(() => token)],
  });
  const sensorOf = new Map(info.sensors.map((s) => [`${s.device}|${s.sensor_type}`, s.id]));
  const decoder = new TextDecoder();
  return {
    subscribe(dashboard, widget, onPoint) {
      const sub = nc.subscribe(`pub.${dashboard.replaceAll("-", "")}.${widget}`);
      (async () => {
        for await (const m of sub) {
          try {
            const pt = JSON.parse(decoder.decode(m.data)) as { device: string; sensor_type: string; value: number; timestamp: string };
            const id = sensorOf.get(`${pt.device}|${pt.sensor_type}`);
            if (id) onPoint({ t: new Date(pt.timestamp).getTime(), sensor_id: id, sensor_type: pt.sensor_type, v: pt.value });
          } catch {
            /* malformed point: skip */
          }
        }
      })().catch(() => {}); // a denied subscription (grants not refreshed yet) ends quietly; the minute reload covers it
      return () => sub.unsubscribe();
    },
    close: () => void nc.close().catch(() => {}),
  };
}

export async function fetchSeries(token: string, sensorIds: string[], minutes: number): Promise<SeriesPoint[]> {
  const res = await fetch(`${API_URL}/api/kiosk/me/series?sensors=${sensorIds.join(",")}&minutes=${minutes}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`series ${res.status}`);
  return res.json();
}
