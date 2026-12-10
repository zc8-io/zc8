import { queryOptions } from "@tanstack/react-query";
import { API_URL, apiFetch } from "./api";
import { withTeam } from "./team-search";

// Facilities API (apps/api/src/routes/facilities.ts; DECISIONS.md D44). The state machine lives in
// apps/api/src/facilities/workflow.ts -- the UI only offers what it allows; the API decides.
export const CATEGORIES = ["leak", "plumbing", "lighting", "electrical", "hvac", "doors_locks", "furniture", "broken", "cleaning", "pest", "grounds", "safety", "other"] as const;
export type Category = (typeof CATEGORIES)[number];
export const PRIORITIES = ["low", "medium", "high", "urgent"] as const;
export type Priority = (typeof PRIORITIES)[number];
export const REQUEST_STATUSES = ["new", "assigned", "in_progress", "on_hold", "resolved", "closed", "cancelled"] as const;
export type RequestStatus = (typeof REQUEST_STATUSES)[number];
export const OPEN_STATUSES: RequestStatus[] = ["new", "assigned", "in_progress", "on_hold"];
export type WorkOrderStatus = "open" | "assigned" | "in_progress" | "on_hold" | "done" | "cancelled";
export type RequestAction = "comment" | "cancel" | "duplicate" | "resolve" | "close" | "confirm" | "reopen";
export type WorkOrderAction = "claim" | "start" | "hold" | "resume" | "complete" | "cancel";
export type PinColor = "red" | "yellow" | "green";
export const SUGGESTED_PRIORITY: Partial<Record<Category, Priority>> = { leak: "high", safety: "urgent", electrical: "high" };
export const REOPEN_DAYS = 14;

export const PIN_HEX: Record<PinColor, string> = { red: "#dc2626", yellow: "#eab308", green: "#16a34a" };
export const pinOf = (s: RequestStatus): PinColor | null =>
  s === "new" || s === "assigned" ? "red" : s === "in_progress" || s === "on_hold" ? "yellow" : s === "resolved" || s === "closed" ? "green" : null;

export type Sla = Record<Priority, { respond: number; resolve: number }>;
export type Overview = {
  me: { id: string; manager: boolean; technician: boolean; orgAdmin: boolean };
  team: { id: string; slug: string } | null;
  settings: { requestPrefix: string; workOrderPrefix: string; resolvedVisibleHours: number; sla: Sla };
  counts: Record<RequestStatus, number>;
  kpis: { open: number; overdue: number; myWorkOrders: number; unassigned: number; resolved30d: number; avgResolveHours30d: number | null; slaMet30d: number | null; avgRating30d: number | null };
  technicians: { id: string; name: string }[];
};
export type ServiceRequest = {
  id: string;
  code: string;
  title: string;
  description: string;
  category: Category;
  priority: Priority;
  status: RequestStatus;
  lat: number | null;
  lng: number | null;
  assetId: string | null;
  assetName: string | null;
  locationText: string | null;
  teamId: string | null;
  duplicateOf: string | null;
  mine: boolean;
  requester: string | null;
  respondBy: string | null;
  resolveBy: string | null;
  respondedAt: string | null;
  resolvedAt: string | null;
  closedAt: string | null;
  rating: number | null;
  feedback: string | null;
  createdAt: string;
  updatedAt: string;
  workOrders: number;
  overdue: boolean;
  responseOverdue: boolean;
  pin: PinColor | null;
  canEdit: boolean;
};
export type WorkOrder = {
  id: string;
  requestId: string;
  code: string;
  title: string;
  instructions: string;
  status: WorkOrderStatus;
  priority: Priority;
  assigneeId: string | null;
  assignee: string | null;
  mine: boolean;
  scheduledFor: string | null;
  dueAt: string | null;
  holdReason: string | null;
  startedAt: string | null;
  completedAt: string | null;
  resolution: string | null;
  cause: string | null;
  laborMinutes: number | null;
  parts: string | null;
  overdue: boolean;
  createdAt: string;
};
export type QueueItem = WorkOrder & { request: { code: string; title: string; category: Category; lat: number | null; lng: number | null; assetId: string | null; assetName: string | null; locationText: string | null; status: RequestStatus } };
export type RequestEvent = { id: string; kind: string; from: string | null; to: string | null; note: string | null; workOrderId: string | null; by: string | null; at: string };
export type Photo = { id: string; stage: "report" | "before" | "after"; workOrderId: string | null; url: string; canDelete: boolean; createdAt: string };
export type RequestDetail = { request: ServiceRequest; workOrders: WorkOrder[]; events: RequestEvent[]; photos: Photo[] };
export type MapPin = { id: string; code: string; title: string; category: Category; priority: Priority; status: RequestStatus; lat: number; lng: number; color: PinColor; createdAt: string; resolvedAt: string | null; mine: boolean };
export type Place = { id: string; name: string; type: string | null; parentId: string | null; coords: { latitude: number; longitude: number } | null };
export type RequestFilter = { status: string; mine?: boolean; q?: string; category?: string; priority?: string };

async function json<T>(res: Response): Promise<T> {
  if (!res.ok) throw new Error(((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? `${res.status}`);
  return res.json() as Promise<T>;
}
export const fBase = (org: string) => `${API_URL}/api/orgs/${org}/facilities`;
// Photos are behind the session cookie on the API's origin: fetched with credentials, shown as blob URLs.
export const photoQuery = (url: string) =>
  queryOptions({
    queryKey: ["facilities-photo", url],
    queryFn: async () => {
      const res = await apiFetch(`${API_URL}${url}`);
      if (!res.ok) throw new Error(`${res.status}`);
      return URL.createObjectURL(await res.blob());
    },
    staleTime: Infinity,
    gcTime: 10 * 60_000,
  });

export const facilitiesOverviewQuery = (org: string, team?: string) =>
  queryOptions({ queryKey: ["facilities", org, team ?? null, "overview"], queryFn: async () => json<Overview>(await apiFetch(withTeam(fBase(org), team))), refetchInterval: 60_000 });

export const requestsQuery = (org: string, team: string | undefined, f: RequestFilter) =>
  queryOptions({
    queryKey: ["facilities", org, team ?? null, "requests", f],
    queryFn: async () => {
      const q = new URLSearchParams({ status: f.status });
      if (f.mine) q.set("mine", "1");
      if (f.q) q.set("q", f.q);
      if (f.category) q.set("category", f.category);
      if (f.priority) q.set("priority", f.priority);
      return (await json<{ requests: ServiceRequest[] }>(await apiFetch(withTeam(`${fBase(org)}/requests?${q}`, team)))).requests;
    },
    placeholderData: (prev) => prev,
    refetchInterval: 60_000,
  });

export const requestQuery = (org: string, team: string | undefined, id: string) =>
  queryOptions({ queryKey: ["facilities", org, team ?? null, "request", id], queryFn: async () => json<RequestDetail>(await apiFetch(withTeam(`${fBase(org)}/requests/${id}`, team))) });

export const queueQuery = (org: string, team: string | undefined, mine: boolean, status = "active") =>
  queryOptions({
    queryKey: ["facilities", org, team ?? null, "queue", mine, status],
    queryFn: async () => (await json<{ workOrders: QueueItem[] }>(await apiFetch(withTeam(`${fBase(org)}/work-orders?status=${status}${mine ? "&mine=1" : ""}`, team)))).workOrders,
    refetchInterval: 60_000,
  });

export const facilitiesMapQuery = (org: string) =>
  queryOptions({ queryKey: ["facilities", org, "map"], queryFn: async () => json<{ resolvedVisibleHours: number; pins: MapPin[] }>(await apiFetch(`${fBase(org)}/map`)), refetchInterval: 60_000 });

export const placesQuery = (org: string) =>
  queryOptions({ queryKey: ["facilities", org, "places"], queryFn: async () => (await json<{ assets: Place[] }>(await apiFetch(`${fBase(org)}/assets`))).assets, staleTime: 300_000 });

export async function fCall<T = unknown>(org: string, team: string | undefined, method: string, path: string, body?: unknown): Promise<T> {
  return json<T>(await apiFetch(withTeam(`${fBase(org)}${path}`, team), { method, headers: body ? { "content-type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined }));
}

// Photos go up as raw bytes, shrunk in the browser first (phones shoot 4000 px / 5 MB+).
export async function shrinkImage(file: File, max = 1600): Promise<Blob> {
  if (!/^image\/(jpeg|png|webp)$/.test(file.type)) throw new Error("PNG, JPEG or WebP");
  const bmp = await createImageBitmap(file).catch(() => null);
  if (!bmp) return file;
  const k = Math.min(1, max / Math.max(bmp.width, bmp.height));
  if (k === 1 && file.size < 1_500_000) return file;
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bmp.width * k);
  canvas.height = Math.round(bmp.height * k);
  canvas.getContext("2d")!.drawImage(bmp, 0, 0, canvas.width, canvas.height);
  return new Promise((ok) => canvas.toBlob((b) => ok(b ?? file), "image/jpeg", 0.85));
}

export async function uploadPhoto(org: string, team: string | undefined, requestId: string, file: File, stage: Photo["stage"], workOrderId?: string) {
  const body = await shrinkImage(file);
  const q = new URLSearchParams({ stage });
  if (workOrderId) q.set("workOrder", workOrderId);
  return json<{ id: string; url: string }>(await apiFetch(withTeam(`${fBase(org)}/requests/${requestId}/photos?${q}`, team), { method: "POST", headers: { "content-type": body.type || "application/octet-stream" }, body }));
}

// Meters between two points (duplicate check: open requests near the new one).
export function distanceM(a: { lat: number; lng: number }, b: { lat: number; lng: number }) {
  const R = 6_371_000,
    rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad,
    dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
