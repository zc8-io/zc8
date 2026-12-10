import { API_URL, apiFetch } from "./api";

// OpenProject mirror (DECISIONS.md D63; apps/api src/routes/pm.ts). Tasks live in OpenProject; zc8
// shows its mirror and creates new ones there, linked with "zc8:{kind}:{uuid}" tokens.
export type PmLinkKind = "device" | "asset" | "sensor" | "item";
export type PmConnection = { id: string; name: string; provider: string; baseUrl: string; projects: string[]; linkField: string | null; enabled: boolean; lastSyncAt: string | null; lastError: string | null; tasks: number; open: number };
export type PmTask = {
  id: string;
  connectionId: string;
  externalId: number;
  projectName: string | null;
  subject: string;
  type: string | null;
  status: string | null;
  isClosed: boolean;
  priority: string | null;
  assignee: string | null;
  author: string | null;
  startDate: string | null;
  dueDate: string | null;
  percentDone: number | null;
  excerpt: string | null;
  links: { kind: PmLinkKind; id: string }[];
  updatedAtExt: string | null;
  url: string;
};

export async function pmCall<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await apiFetch(`${API_URL}${path}`, { method, headers: body ? { "Content-Type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined });
  const data = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!res.ok) throw new Error(data?.error ?? `${res.status}`);
  return data as T;
}

export const pmConnectionsQuery = (org: string) => ({
  queryKey: ["pm", org, "connections"],
  queryFn: () => pmCall<{ canAdmin: boolean; connections: PmConnection[] }>("GET", `/api/orgs/${org}/pm/connections`),
});

export const pmTasksQuery = (org: string, f: { kind?: PmLinkKind | "none"; id?: string; open?: "1" | "0" | "all"; q?: string }) => ({
  queryKey: ["pm", org, "tasks", f],
  queryFn: () => {
    const q = new URLSearchParams(Object.entries(f).filter(([, v]) => v) as [string, string][]);
    return pmCall<{ tasks: PmTask[] }>("GET", `/api/orgs/${org}/pm/tasks?${q}`);
  },
  staleTime: 30_000,
});

export const pmOpenCountsQuery = (org: string, kind: PmLinkKind) => ({
  queryKey: ["pm", org, "open-counts", kind],
  queryFn: () => pmCall<{ counts: Record<string, number> }>("GET", `/api/orgs/${org}/pm/open-counts?kind=${kind}`),
  staleTime: 60_000,
});
