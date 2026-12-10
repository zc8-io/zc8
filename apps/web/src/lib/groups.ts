import { API_URL, apiFetch } from "@/lib/api";
import type { Visibility } from "@/lib/admin-api";
import { t } from "@/i18n";

// Groups of devices, assets or sensors (DECISIONS.md D58; apps/api/src/routes/groups.ts).
export type GroupKind = "device" | "asset" | "sensor";
export type Group = { id: string; kind: GroupKind; name: string; description: string | null; teamId: string; visibility: Visibility; members: string[]; canManage: boolean };
export type GroupsData = { settings: { managers: "admins" | "leads" }; canAdmin: boolean; manageTeams: string[]; teams: { id: string; name: string; slug: string }[]; groups: Group[] };

export async function groupsCall<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await apiFetch(`${API_URL}${path}`, { method, headers: body ? { "Content-Type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined });
  const data = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
  // Say which call failed, with its status: a bare "404" tells nobody anything.
  if (!res.ok) throw new Error(t("groups.callFailed", { method, status: res.status, error: data?.error ?? res.statusText }));
  return data as T;
}

export const groupsQuery = (org: string) => ({ queryKey: ["groups", org], queryFn: () => groupsCall<GroupsData>("GET", `/api/orgs/${org}/groups`) });
