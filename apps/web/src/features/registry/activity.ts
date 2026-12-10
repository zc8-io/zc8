import { registryFetch } from "./api";
import type { Device, Sensor } from "./types";

// GET /api/registry/v0.1/activity (apps/api routes/registry.ts): when each device was last heard and
// the newest value of each of its sensor types -- from NATS KV LAST, else the newest stored reading
// (InfluxDB, last 7 days), else the network server's last uplink.
export type ActivitySource = "nats" | "influx" | "lns";
export type Activity = {
  devices: Record<string, { t: number; source: ActivitySource }>;
  values: Record<string, Record<string, { v: number; t: number }>>;
};

export const activityQuery = {
  queryKey: ["registry", "activity"] as const,
  queryFn: () => registryFetch<Activity>("/activity"),
  staleTime: 30_000,
  refetchInterval: 60_000,
};

const key = (id: string) => id.toLowerCase();

export const deviceSeen = (a: Activity | undefined, deviceId: string) => a?.devices[key(deviceId)] ?? a?.devices[deviceId];

export const sensorLast = (a: Activity | undefined, s: Pick<Sensor, "device_id" | "sensor_type">) => (a?.values[key(s.device_id)] ?? a?.values[s.device_id])?.[s.sensor_type];

// An asset was last active when any of its devices was (or any sensor moved onto it read last).
export function assetSeen(a: Activity | undefined, assetId: string, devices: Device[], sensors: Sensor[]): { t: number; source: ActivitySource } | undefined {
  if (!a) return undefined;
  let best: { t: number; source: ActivitySource } | undefined;
  const take = (x: { t: number; source: ActivitySource } | undefined) => {
    if (x && (!best || x.t > best.t)) best = x;
  };
  for (const d of devices) if (d.asset_id === assetId) take(deviceSeen(a, d.id));
  for (const s of sensors) {
    if (s.asset_id !== assetId) continue;
    const v = sensorLast(a, s);
    if (v) take({ t: v.t, source: deviceSeen(a, s.device_id)?.source ?? "influx" });
  }
  return best;
}
