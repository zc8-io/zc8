import { queryOptions } from "@tanstack/react-query";
import { API_URL, apiFetch } from "./api";
import { withTeam } from "./team-search";

// Manufacturing API (apps/api/src/routes/manufacturing.ts; DECISIONS.md D35, renamed D80; one org app since D43).
// teamOwned = the caller may edit it (their palette); teamId = the team that owns it.
export type IndustryAsset = { id: string; name: string; slug: string; type: string | null; parentId: string | null; teamId: string | null; teamOwned: boolean };
export type IndustryDevice = { id: string; model: string; label: string; assetId: string | null; teamId: string | null; teamOwned: boolean; allow: boolean; sensorTypes: string[] };
export type IndustryLine = { id: string; name: string; description: string | null; team: string | null; teamId: string | null; canManage: boolean; steps: string[] };
export type ManufacturingSnapshot = {
  team: { id: string; slug: string } | null;
  canManage: boolean;
  canCreate: boolean;
  owners: { org: boolean; teams: { id: string; slug: string }[] };
  lines: IndustryLine[];
  assets: IndustryAsset[];
  devices: IndustryDevice[];
};
export type DeviceState = "running" | "idle" | "fault" | "offline";
export type IndustryLive = Record<string, { state: DeviceState; lastSeen: number | null; values: Record<string, number> }>;

// Suggested block kinds (assets.asset_type is open vocabulary; these get an icon).
export const BLOCK_TYPES = ["robot", "conveyor", "feeder", "station", "inspection", "packing", "machine", "buffer", "plant"] as const;

async function json<T>(res: Response): Promise<T> {
  if (!res.ok) throw new Error(((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? `${res.status}`);
  return res.json() as Promise<T>;
}
const url = (org: string, team: string | undefined, path = "") => withTeam(`${API_URL}/api/orgs/${org}/manufacturing${path}`, team);

export const manufacturingQuery = (org: string, team: string | undefined) =>
  queryOptions({ queryKey: ["manufacturing", org, team ?? null], queryFn: async () => json<ManufacturingSnapshot>(await apiFetch(url(org, team))) });

export const manufacturingLiveQuery = (org: string, team: string | undefined) =>
  queryOptions({
    queryKey: ["manufacturing", org, team ?? null, "live"],
    queryFn: async () => json<IndustryLive>(await apiFetch(url(org, team, "/live"))),
    refetchInterval: 30_000,
  });

export async function manufacturingCall<T = unknown>(org: string, team: string | undefined, method: "POST" | "PATCH" | "PUT" | "DELETE", path: string, body?: unknown) {
  return json<T>(
    await apiFetch(url(org, team, path), {
      method,
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    }),
  );
}

// A block's state = the worst of its devices' (fault > running > idle > offline when none report).
export function blockState(deviceIds: string[], live: IndustryLive | undefined): DeviceState | "empty" {
  if (!deviceIds.length) return "empty";
  const states = deviceIds.map((d) => live?.[d]?.state ?? "offline");
  if (states.includes("fault")) return "fault";
  if (states.includes("running")) return "running";
  if (states.includes("idle")) return "idle";
  return "offline";
}
