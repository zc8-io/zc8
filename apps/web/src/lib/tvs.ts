import { queryOptions } from "@tanstack/react-query";
import { API_URL, apiFetch } from "./api";
import { withTeam } from "./team-search";

// Cameras app API (apps/api/src/routes/cameras.ts; DECISIONS.md D27; one org app since D43 -- `team`
// = a team's view, for the list and for who runs a new camera).
// "rtsp": pulled by the platform's MediaMTX gateway, played as WebRTC with HLS fallback (D32).
// "srt" (D78): pushed by an encoder / OBS / vMix over SRT to a ZCTV agent; played like "rtsp".
export const STREAM_KINDS = ["rtsp", "srt", "hls", "mjpeg", "snapshot", "embed"] as const;
// + "drone": an aircraft's live video, created by the Drones app (D54); played like "rtsp".
export type StreamKind = (typeof STREAM_KINDS)[number] | "drone";
export type Stream = {
  id: string;
  name: string;
  location: string | null;
  assetId: string | null;
  kind: StreamKind;
  url: string;
  snapshotIntervalSec: number;
  enabled: boolean;
  sort: number;
  // RTSP: the pinned video gateway (null = automatic).
  agentId: string | null;
  // RTSP cameras: the apps/api endpoint that hands out WebRTC/HLS play info (set by the queries here).
  playUrl?: string;
  team?: string | null;
  teamId?: string | null;
  // D43: "org" = everyone with the app sees it; "team" = only its team (and org owners/admins).
  visibility?: "org" | "team";
  // The registry device carrying this camera's data (people count, ...); null = video only.
  deviceId?: string | null;
  canManage?: boolean;
};

async function json<T>(res: Response): Promise<T> {
  if (!res.ok) throw new Error(((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? `${res.status}`);
  return res.json() as Promise<T>;
}
const base = (org: string) => `${API_URL}/api/orgs/${org}/tvs`;
const playUrl = (org: string, id: string) => `${base(org)}/${id}/play`;
// Video gateways an RTSP camera may use (the org's own + shared), for managers' gateway picker.
export type AgentOption = { id: string; name: string; site: string | null; shared: boolean; online: boolean };
export type StreamsView = {
  team: { id: string; slug: string } | null;
  canManage: boolean;
  canCreate: boolean;
  owners: { org: boolean; teams: { id: string; slug: string }[] };
  streaming: boolean;
  agents: AgentOption[];
  devices: { id: string; label: string }[];
  cameras: Stream[];
};
// Latest readings of each camera's linked device, by camera id.
export type StreamReadings = Record<string, { type: string; v: number; t: number }[]>;
export const streamReadingsQuery = (org: string, team: string | undefined) =>
  queryOptions({
    queryKey: ["cameras", org, team ?? null, "readings"],
    queryFn: async () => json<StreamReadings>(await apiFetch(withTeam(`${base(org)}/readings`, team))),
    refetchInterval: 30_000,
  });
export const streamsQuery = (org: string, team: string | undefined) =>
  queryOptions({
    queryKey: ["cameras", org, team ?? null],
    queryFn: async () => {
      const r = await json<StreamsView>(await apiFetch(withTeam(base(org), team)));
      return { ...r, cameras: r.cameras.map((c) => ({ ...c, playUrl: playUrl(org, c.id) })) };
    },
  });
export async function tvCall(org: string, team: string | undefined, method: "POST" | "PATCH" | "DELETE", id: string | null, body?: unknown) {
  return json(
    await apiFetch(withTeam(id ? `${base(org)}/${id}` : base(org), team), {
      method,
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    }),
  );
}

// Cameras for the sensor map's cameras layer (apps/api/src/routes/map-layers.ts).
export type MapStream = Stream & { lat: number | null; lng: number | null; team: string | null; canManage: boolean };
export const mapStreamsQuery = (org: string) =>
  queryOptions({
    queryKey: ["cameras", org, "map"],
    queryFn: async () => (await json<MapStream[]>(await apiFetch(`${API_URL}/api/orgs/${org}/map/cameras`))).map((c) => ({ ...c, playUrl: playUrl(org, c.id) })),
  });

// D78: a stream's SRT links -- `publish` for an SRT sender (kind "srt"), `read` for OBS/vMix pulling any
// gateway-carried stream (apps/api GET /api/orgs/:org/tvs/:id/srt; managers only).
export type SrtLinks = { gateway: string | null; publish: string | null; read: string | null };
export async function fetchSrtLinks(org: string, team: string | undefined, id: string): Promise<SrtLinks> {
  return json(await apiFetch(withTeam(`${base(org)}/${id}/srt`, team)));
}
