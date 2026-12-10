import { queryOptions } from "@tanstack/react-query";
import { API_URL, apiFetch } from "./api";
import { withTeam } from "./team-search";

// Drones app API (apps/api/src/routes/drones.ts; DECISIONS.md D54).

export type DronePosition = { lat: number; lng: number; height?: number; elevation?: number; heading?: number; speed?: number; mode?: number; battery?: number; at: string };
export type Aircraft = {
  id: string;
  name: string;
  model: string;
  teamId: string | null;
  team: string | null;
  aircraftSn: string | null;
  rcSn: string | null;
  controller: string;
  // cloud = DJI Pilot 2 (paired: telemetry, routes, video on command); rtmp = DJI Fly, live video only (D65).
  link: "cloud" | "rtmp";
  registryDeviceId: string | null;
  paired: boolean;
  onlineAt: string | null;
  lastPosition: DronePosition | null;
  lastSeenAt: string | null;
  manage: boolean;
  operate: boolean;
  flight: { id: string; startedAt: string | null } | null;
  // Live video (D54 phase 2): what Pilot 2 offers, what it streams, the last command's outcome.
  cameraId: string | null;
  videos: { videoId: string; camera: string; type: string | null; switchable: string[] }[];
  liveStatus: { video_id: string; video_type?: string; video_quality?: number; status?: number; error_status?: number }[] | null;
  liveCommand: { method: string; videoId: string; at: string; result: number | null; error: string | null; answeredAt: string | null } | null;
};
export type Waypoint = { lat: number; lng: number; height?: number; speed?: number; actions?: { type: "photo" | "video_start" | "video_stop" | "hover" | "gimbal"; seconds?: number; pitch?: number }[] };
export type Route = { id: string; name: string; model: string; teamId: string | null; heightM: number; speedMs: number; finish: "goHome" | "autoLand" | "noAction"; waypoints: Waypoint[]; updatedAt: string; manage: boolean };
export type ModelCodes = { model: string; droneEnum: number; droneSubEnum: number | null; payloadEnum: number | null; payloadPosition: number; learnedAt: string };
export type DronesData = { team: { id: string; slug: string } | null; canCreate: boolean; owners: { org: boolean; teams: { id: string; slug: string }[] }; aircraft: Aircraft[]; routes: Route[]; codes: ModelCodes[] };
export type FlightAuthorization = { sarpas?: string; sarpasValidUntil?: string; flysafe?: string; notes?: string; checklist?: Record<string, boolean> };
export type FlightSummary = {
  id: string;
  status: "planned" | "flying" | "done";
  startedAt: string | null;
  endedAt: string | null;
  distanceM: number | null;
  maxElevationM: number | null;
  batteryStart: number | null;
  batteryEnd: number | null;
  authorization: FlightAuthorization;
  notes: string | null;
  createdAt: string;
};
export type TrackPoint = [number, number, number, number | null, number | null];
export type Flight = FlightSummary & { aircraftId: string; track: TrackPoint[]; homeLat: number | null; homeLng: number | null };

// DJI mode_code (Cloud API aircraft properties).
export const FLIGHT_MODES: Record<number, string> = {
  0: "standby",
  1: "takeoffPrep",
  2: "takeoffReady",
  3: "manual",
  4: "takeoff",
  5: "wayline",
  6: "panorama",
  7: "tracking",
  8: "adsb",
  9: "returnHome",
  10: "landing",
  11: "forcedLanding",
  12: "threeBladeLanding",
  13: "upgrading",
  14: "disconnected",
};
export const airborne = (mode?: number) => mode !== undefined && ![0, 1, 2, 13, 14].includes(mode);

async function json<T>(res: Response): Promise<T> {
  if (!res.ok) throw new Error(((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? `${res.status}`);
  return res.json() as Promise<T>;
}
const url = (org: string, team: string | undefined, path = "") => withTeam(`${API_URL}/api/orgs/${org}/drones${path}`, team);

export const dronesQuery = (org: string, team: string | undefined) =>
  queryOptions({ queryKey: ["drones", org, team ?? null], queryFn: async () => json<DronesData>(await apiFetch(url(org, team))), refetchInterval: 3_000 });
export const flightsQuery = (org: string, team: string | undefined, aircraftId: string) =>
  queryOptions({ queryKey: ["drones", org, team ?? null, "flights", aircraftId], queryFn: async () => json<FlightSummary[]>(await apiFetch(url(org, team, `/aircraft/${aircraftId}/flights`))), refetchInterval: 15_000 });
export const flightQuery = (org: string, team: string | undefined, id: string, live: boolean) =>
  queryOptions({ queryKey: ["drones", org, team ?? null, "flight", id], queryFn: async () => json<Flight>(await apiFetch(url(org, team, `/flights/${id}`))), refetchInterval: live ? 5_000 : false });

export async function dronesCall<T = unknown>(org: string, team: string | undefined, method: "POST" | "PATCH" | "DELETE", path: string, body?: unknown) {
  return json<T>(await apiFetch(url(org, team, path), { method, headers: body ? { "Content-Type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined }));
}
export const playUrl = (org: string, team: string | undefined, aircraftId: string) => url(org, team, `/aircraft/${aircraftId}/play`);
export const kmzUrl = (org: string, team: string | undefined, routeId: string) => url(org, team, `/routes/${routeId}/kmz`);
export async function learnCodes(org: string, team: string | undefined, model: string, file: File) {
  return json<ModelCodes>(await apiFetch(url(org, team, `/models/${model}/learn`), { method: "POST", body: file, headers: { "Content-Type": "application/octet-stream" } }));
}

export const haversine = (a: { lat: number; lng: number }, b: { lat: number; lng: number }) => {
  const r = 6371000;
  const p1 = (a.lat * Math.PI) / 180;
  const p2 = (b.lat * Math.PI) / 180;
  const dp = ((b.lat - a.lat) * Math.PI) / 180;
  const dl = ((b.lng - a.lng) * Math.PI) / 180;
  const h = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * r * Math.asin(Math.sqrt(h));
};
export const routeLength = (w: Waypoint[]) => w.slice(1).reduce((s, p, i) => s + haversine(w[i]!, p), 0);
