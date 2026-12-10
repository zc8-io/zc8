import { queryOptions } from "@tanstack/react-query";
import type { SensorReadings, SensorsResponse, SensorType } from "@zc8/types";
import { API_URL } from "@/lib/host";

// Single SPA now -- no more Server/Client Component split, so no more
// API_INTERNAL_URL (that was only ever for server-side fetches reaching the
// api service's Docker-internal address; everything here runs in the
// browser). VITE_API_URL is this app's own build-time-inlined client env var
// (same role NEXT_PUBLIC_API_URL played).
export { API_URL };

// Every call to apps/api goes through this: credentials "include" sends the Better Auth session
// cookie cross-origin (web and API are different hosts), which the API's data routes now require
// (apps/api/src/access/guard.ts). A plain fetch() would arrive anonymous and get 401/404.
export function apiFetch(input: string, init: RequestInit = {}): Promise<Response> {
  return fetch(input, { ...init, credentials: "include" });
}

async function fetchJson<T>(path: string): Promise<T> {
  const res = await apiFetch(`${API_URL}${path}`);
  if (!res.ok) throw new Error(`${path} responded ${res.status}`);
  return res.json() as Promise<T>;
}

// staleTime 30s -- same freshness window the old `next: { revalidate: 30 }`
// gave these fetches; TanStack Query's own cache does the job here instead.
export const energySensorsQuery = queryOptions({
  queryKey: ["energy", "sensors"],
  queryFn: () => fetchJson<SensorsResponse>("/api/energy/sensors"),
  staleTime: 30_000,
});

export const waterSensorsQuery = queryOptions({
  queryKey: ["water", "sensors"],
  queryFn: () => fetchJson<SensorsResponse>("/api/water/sensors"),
  staleTime: 30_000,
});

export const restaurantsQuery = queryOptions({
  queryKey: ["restaurant", "sensors"],
  queryFn: () => fetchJson<SensorsResponse>("/api/restaurant/sensors"),
  staleTime: 30_000,
});

// Exposed as a plain function too (not just the queryOptions below) - SensorInfoWindow (part of
// the unreachable SensorMap tree, see src/features/maps/SensorMap.tsx's own comment) needs one
// fetch per sensor inside a loop, which can't go through a hook-based useQuery call.
export function fetchSensorReadings(deviceId: string, type: SensorType, limit = 1): Promise<SensorReadings> {
  return fetchJson<SensorReadings>(`/api/${type}/sensors/${deviceId}/readings?limit=${limit}`);
}

export const sensorReadingsQuery = (deviceId: string, type: SensorType, limit = 1) =>
  queryOptions({
    queryKey: ["sensor-readings", type, deviceId, limit],
    queryFn: () => fetchSensorReadings(deviceId, type, limit),
    staleTime: 30_000,
  });

// A one-off download action, not a query -- no caching makes sense for a report PDF.
export async function getRestaurantReport(deviceId: string, date: Date = new Date()): Promise<Blob | undefined> {
  try {
    const query = new URLSearchParams({ date: `${date}` }).toString();
    const response = await apiFetch(`${API_URL}/api/reports/${deviceId}?${query}`);
    return await response.blob();
  } catch (error) {
    console.error("Failed to get the report PDF:", error);
  }
}
