import { API_URL, apiFetch } from "./api";

// Race analysis API (apps/api/src/routes/race.ts; DECISIONS.md D26).
export type RaceSession = { deviceId: string; start: string; end: string; samples: number };
export type RaceChannel = { channel: string; message: string; samples: number };

async function json<T>(res: Response): Promise<T> {
  if (!res.ok) throw new Error(((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? `${res.status}`);
  return res.json() as Promise<T>;
}
export const fetchSessions = async (org: string) =>
  json<{ available: boolean; reason?: string; sessions: RaceSession[] }>(await apiFetch(`${API_URL}/api/orgs/${org}/race/sessions?days=60`));
export const fetchChannels = async (org: string, device: string, from: string, to: string) =>
  json<RaceChannel[]>(await apiFetch(`${API_URL}/api/orgs/${org}/race/channels?${new URLSearchParams({ device, from, to })}`));
export const fetchRaceData = async (org: string, device: string, from: string, to: string, channels: string[]) =>
  json<{ channels: Record<string, { t: number[]; v: number[] }> }>(
    await apiFetch(`${API_URL}/api/orgs/${org}/race/data?${new URLSearchParams({ device, from, to, channels: channels.join(",") })}`),
  );
