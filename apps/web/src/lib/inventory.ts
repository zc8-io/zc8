import { queryOptions } from "@tanstack/react-query";
import { API_URL, apiFetch } from "./api";
import { withTeam } from "./team-search";

// Inventory API (apps/api/src/routes/inventory.ts; DECISIONS.md D39, renamed D81).
export const ITEM_STATUSES = ["in_stock", "in_use", "installed", "maintenance", "lost", "retired"] as const;
export type ItemStatus = (typeof ITEM_STATUSES)[number];
// D93: storage only -- places (sites, buildings, rooms...) come from Smart Buildings (Overview.places).
export const LOCATION_KINDS = ["cabinet", "shelf", "bin", "other"] as const;
export type LocationKind = (typeof LOCATION_KINDS)[number];
export type Action = "check_out" | "return" | "move" | "audit" | "install" | "maintenance" | "retire" | "lost" | "found";

export type Location = { id: string; teamId: string | null; parentId: string | null; placeId: string | null; kind: LocationKind; name: string; code: string | null; canEdit: boolean };
// D93: a place (Smart Buildings) or an equipment asset, as Inventory's pickers see them
export type PlaceNode = { id: string; name: string; kind: string | null; category: "place" | "equipment"; parentId: string | null; ancestors: string[]; mobile: boolean; teamId: string | null };
export type Team = { id: string; slug: string; name: string };
export type Overview = {
  settings: { codePrefix: string; codeDigits: number; nextSeq: number; numbering: "auto" | "external" };
  orgAdmin: boolean;
  editTeams: string[];
  memberTeams: string[];
  teams: Team[];
  locations: Location[];
  places: PlaceNode[];
  equipment: PlaceNode[];
  counts: Record<ItemStatus, number>;
  overdue: number;
  slice: string | null;
  me: string;
};
export type Item = {
  id: string;
  teamId: string | null;
  code: string | null; // null = to be labeled (D86: a device's item in an org with external numbering)
  name: string;
  category: string | null;
  manufacturer: string | null;
  model: string | null;
  serialNumber: string | null;
  rfidEpc: string | null;
  status: ItemStatus;
  locationId: string | null;
  holderUserId: string | null;
  holderName: string | null;
  holder: string | null;
  dueAt: string | null;
  deviceId: string | null;
  device: { id: string; label: string; model: string | null } | null;
  assetId: string | null;
  assetName: string | null;
  acquiredAt: string | null;
  value: string | null;
  notes: string | null;
  overdue: boolean;
  canEdit: boolean;
  createdAt: string;
  updatedAt: string;
};
export type Movement = {
  id: string;
  kind: "created" | "edit" | Action;
  fromStatus: ItemStatus | null;
  toStatus: ItemStatus | null;
  fromLocationId: string | null;
  toLocationId: string | null;
  holder: string | null;
  dueAt: string | null;
  note: string | null;
  by: string | null;
  at: string;
};
export type ItemFilter = { q?: string; status?: string; team?: string; location?: string; holder?: string; overdue?: boolean };

async function json<T>(res: Response): Promise<T> {
  if (!res.ok) throw new Error(((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? `${res.status}`);
  return res.json() as Promise<T>;
}
export const whBase = (org: string) => `${API_URL}/api/orgs/${org}/inventory`;

export const overviewQuery = (org: string, slice?: string) =>
  queryOptions({ queryKey: ["inventory", org, slice ?? "", "overview"], queryFn: async () => json<Overview>(await apiFetch(withTeam(whBase(org), slice))) });

export const itemsQuery = (org: string, slice: string | undefined, f: ItemFilter) =>
  queryOptions({
    queryKey: ["inventory", org, slice ?? "", "items", f],
    queryFn: async () => {
      const q = new URLSearchParams();
      if (f.q) q.set("q", f.q);
      if (f.status) q.set("status", f.status);
      if (f.team) q.set("team", f.team);
      if (f.location) q.set("location", f.location);
      if (f.holder) q.set("holder", f.holder);
      if (f.overdue) q.set("overdue", "1");
      if (slice) q.set("slice", slice);
      return json<{ items: Item[] }>(await apiFetch(`${whBase(org)}/items?${q}`));
    },
    placeholderData: (prev) => prev,
  });

export const itemQuery = (org: string, id: string) =>
  queryOptions({ queryKey: ["inventory", org, "item", id], queryFn: async () => json<{ item: Item; movements: Movement[] }>(await apiFetch(`${whBase(org)}/items/${id}`)) });

export const peopleQuery = (org: string) =>
  queryOptions({ queryKey: ["inventory", org, "people"], queryFn: async () => (await json<{ people: { id: string; name: string }[] }>(await apiFetch(`${whBase(org)}/people`))).people, staleTime: 300_000 });
export const devicesQuery = (org: string) =>
  queryOptions({
    queryKey: ["inventory", org, "devices"],
    queryFn: async () => (await json<{ devices: { id: string; label: string; model: string | null; kind: string; serial: string | null }[] }>(await apiFetch(`${whBase(org)}/devices`))).devices,
  });
export const assetsQuery = (org: string) =>
  queryOptions({ queryKey: ["inventory", org, "assets"], queryFn: async () => (await json<{ assets: { id: string; name: string; type: string | null }[] }>(await apiFetch(`${whBase(org)}/assets`))).assets, staleTime: 300_000 });

export async function lookup(org: string, code: string) {
  return (await json<{ items: Item[] }>(await apiFetch(`${whBase(org)}/lookup?code=${encodeURIComponent(code)}`))).items;
}

export async function whCall<T = unknown>(org: string, method: string, path: string, body?: unknown): Promise<T> {
  return json<T>(await apiFetch(`${whBase(org)}${path}`, { method, headers: body ? { "content-type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined }));
}

// The item's QR link: this origin + /w/{id as 32 hex} (routes/w.$id.tsx resolves it after sign-in).
export const itemLink = (id: string) => `${window.location.origin}/w/${id.replaceAll("-", "")}`;

// "Campus > Bloco H > Almoxarifado > Prateleira A"
type PathNode = { name: string; parentId: string | null };

// Storage and places in one index: a top-level storage spot's parent is its place, so paths read
// "Campus › Bloco H › Almoxarifado › Shelf A".
export function locationIndex(ov: Pick<Overview, "locations" | "places" | "equipment">): Map<string, PathNode & Partial<Location>> {
  const m = new Map<string, PathNode & Partial<Location>>();
  for (const p of [...ov.places, ...ov.equipment]) m.set(p.id, { name: p.name, parentId: p.parentId });
  for (const l of ov.locations) m.set(l.id, { ...l, parentId: l.parentId ?? l.placeId });
  return m;
}

export function locationPath(locs: Map<string, PathNode>, id: string | null, max = 8): string {
  const parts: string[] = [];
  for (let cur = id ? locs.get(id) : undefined, n = 0; cur && n < max; cur = cur.parentId ? locs.get(cur.parentId) : undefined, n++) parts.unshift(cur.name);
  return parts.join(" › ");
}

// Depth-first by path, so a <select> reads like a tree.
export function sortedLocations(list: Location[], locs: Map<string, PathNode>) {
  return [...list].sort((a, b) => locationPath(locs, a.id).localeCompare(locationPath(locs, b.id)));
}
