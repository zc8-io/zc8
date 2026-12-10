import { apiFetch } from "@/lib/api";
import { API_URL } from "@/lib/host";

// Registry API client. Auth is the Better Auth session cookie (apiFetch sends credentials); the
// API scopes everything to the session's active org (apps/api/src/access/guard.ts).
const API_BASE_URL = API_URL;
const API_BASE = `${API_BASE_URL}/api/registry/v0.1`;

export async function registryFetch<T>(path: string, options: RequestInit = {}): Promise<T> {
  const headers = new Headers(options.headers);
  headers.set("Content-Type", "application/json");
  const res = await apiFetch(`${API_BASE}${path}`, { ...options, headers });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `${res.status} ${res.statusText}`);
  return body;
}
