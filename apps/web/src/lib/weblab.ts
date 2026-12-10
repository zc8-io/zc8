import { useEffect, useRef, useState } from "react";
import { queryOptions } from "@tanstack/react-query";
import { API_URL, apiFetch } from "./api";
import { withTeam } from "./team-search";

// WebLab app API (apps/api/src/routes/weblab.ts; DECISIONS.md D36).
export type RigKind = "tank" | "stepper" | "thermal";
export const RIG_KINDS: RigKind[] = ["tank", "stepper", "thermal"];
export type Audience = "team" | "org";
export type ParamSpec = { type: "number"; min: number; max: number } | { type: "boolean" } | { type: "enum"; values: string[] };
export type Frame = { t: number; v: Record<string, number> };

export type RigSummary = {
  id: string;
  name: string;
  kind: RigKind;
  audience: Audience;
  driver: "sim" | "device";
  enabled: boolean;
  public: boolean;
  team?: string | null; // the team that runs it (D43)
  canManage?: boolean;
  controller: { name: string; me: boolean } | null;
  queueLength: number;
  watchers: number;
};

export type RigState = {
  rig: {
    id: string;
    name: string;
    description: string | null;
    kind: RigKind;
    audience: Audience;
    driver: "sim" | "device";
    deviceId?: string | null;
    enabled: boolean;
    sessionMinutes: number;
    // A Cameras-app camera (cameraId; RTSP ones play over WebRTC via `${rig}/camera/play`) or a direct URL.
    camera: { kind: "rtsp" | "hls" | "mjpeg" | "snapshot" | "embed"; url: string | null; cameraId: string | null; name: string | null; streaming: boolean } | null;
    public: boolean;
  };
  spec: { params: Record<string, ParamSpec>; defaults: Record<string, unknown>; safe: Record<string, unknown>; values: [string, string][] };
  params: Record<string, unknown>;
  epoch: number;
  rigEpoch: number | null;
  serverTime: number;
  watchers: number;
  active: { sessionId?: string; userId?: string; name?: string; startedAt: string; expiresAt: string; grantedBy: string | null } | null;
  queue: { sessionId: string; userId: string; name: string; place: number; requestedAt: string }[];
  queueLength: number;
  me: { status: "queued" | "active" | null; place: number | null; epoch: number | null; canManage: boolean } | null;
  log: { id: string; at: string; change: Record<string, unknown>; status: "applied" | "sent" | "failed"; error: string | null; latencyMs: number | null; by: string }[];
  history?: Frame[];
};

async function json<T>(res: Response): Promise<T> {
  if (!res.ok) throw new Error(((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? `${res.status}`);
  return res.json() as Promise<T>;
}

// One org app since D43: a rig's endpoints need no team; the list (and a new rig's owner) take the
// open team view (?team=).
export const weblabBase = (org: string) => `${API_URL}/api/orgs/${org}/weblab`;
export const publicBase = (token: string) => `${API_URL}/api/public/weblab/${token}`;

export const rigsQuery = (org: string, team: string | undefined) =>
  queryOptions({
    queryKey: ["weblab", org, team ?? null],
    queryFn: async () =>
      json<{ team: { id: string; slug: string } | null; canManage: boolean; canCreate: boolean; owners: { org: boolean; teams: { id: string; slug: string }[] }; isMember: boolean; kinds: RigKind[]; rigs: RigSummary[] }>(
        await apiFetch(withTeam(weblabBase(org), team)),
      ),
    refetchInterval: 15_000,
  });

export async function weblabCall<T = { ok: true }>(org: string, team: string | undefined, method: string, path: string, body?: unknown): Promise<T> {
  return json<T>(
    await apiFetch(path.startsWith("/rigs/") ? `${weblabBase(org)}${path}` : withTeam(`${weblabBase(org)}${path}`, team), {
      method,
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
}

export type Live = "connecting" | "live" | "offline";

// A rig's state + live frames: the state is fetched once (with 15 min of history) and refetched on
// every "state" signal from the stream; frames append to a ring kept in a ref (charts read it per
// animation frame, so 5 Hz of readings never re-render React). `url` = the rig endpoint (team or
// public); `${url}/stream` is its SSE.
export function useRigLive(url: string | null) {
  // Everything is tagged with the url it belongs to, so switching rigs shows nothing stale and the
  // effect never has to reset state synchronously.
  const [st, setSt] = useState<{ url: string; state: RigState | null; error: string | null; live: Live; last: Frame | null }>({ url: "", state: null, error: null, live: "connecting", last: null });
  const frames = useRef<Frame[]>([]);
  const offset = useRef(0); // server clock - local clock, for countdowns

  useEffect(() => {
    if (!url) return;
    let cancelled = false;
    frames.current = [];
    const patch = (p: Partial<typeof st>) => !cancelled && setSt((cur) => ({ ...(cur.url === url ? cur : { url, state: null, error: null, live: "connecting" as Live, last: null }), ...p }));
    const load = async (withHistory: boolean) => {
      try {
        const s = await json<RigState>(await apiFetch(withHistory ? url : `${url}${url.includes("?") ? "&" : "?"}history=0`));
        if (cancelled) return;
        offset.current = s.serverTime - Date.now();
        if (s.history) {
          frames.current = s.history;
          patch({ state: s, last: s.history.at(-1) ?? null });
        } else patch({ state: s });
      } catch (e) {
        patch({ error: (e as Error).message });
      }
    };
    void load(true);
    const es = new EventSource(`${url}/stream`, { withCredentials: true });
    let lastSeen = 0;
    let uiTick = 0;
    es.onopen = () => patch({ live: "live" });
    es.onerror = () => patch({ live: es.readyState === EventSource.CLOSED ? "offline" : "connecting" });
    es.onmessage = (m) => {
      const e = JSON.parse(m.data) as { type: "frame"; t: number; v: Record<string, number> } | { type: "state" } | { type: "watchers"; n: number };
      if (e.type === "state") return void load(false);
      if (e.type === "watchers") return void (!cancelled && setSt((cur) => (cur.url === url && cur.state ? { ...cur, state: { ...cur.state, watchers: e.n } } : cur)));
      lastSeen = Date.now();
      const f = { t: e.t, v: e.v };
      const arr = frames.current;
      arr.push(f);
      if (arr.length > 6000) arr.splice(0, arr.length - 6000);
      if (lastSeen - uiTick > 250) {
        uiTick = lastSeen;
        patch({ last: f, live: "live" });
      }
    };
    // No frame for 5 s on an open stream = the rig went quiet.
    const watchdog = setInterval(() => {
      if (es.readyState === EventSource.OPEN && lastSeen && Date.now() - lastSeen > 5000) patch({ live: "offline" });
    }, 1000);
    return () => {
      cancelled = true;
      es.close();
      clearInterval(watchdog);
    };
  }, [url]);

  const mine = url && st.url === url ? st : null;
  return { state: mine?.state ?? null, error: mine?.error ?? null, live: mine?.live ?? ("connecting" as Live), frames, last: mine?.last ?? null, serverNow: () => Date.now() + offset.current };
}

// Re-render every `ms` (countdowns).
export function useTicker(ms = 1000) {
  const [, set] = useState(0);
  useEffect(() => {
    const id = setInterval(() => set((n) => n + 1), ms);
    return () => clearInterval(id);
  }, [ms]);
}
