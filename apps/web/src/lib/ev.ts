import { queryOptions } from "@tanstack/react-query";
import { API_URL, apiFetch } from "./api";
import { t } from "@/i18n";

// xEV Charging (apps/api/src/routes/ev.ts; DECISIONS.md D60).
export type EvSession = { id: string; connectorId: number; mine: boolean; user: string | null; startedAt: string; energyKwh: number; powerW: number | null; lastMeterAt: string | null; cost: number | null; currency: string; authorized: boolean; limitKw: number | null };
export type EvCharger = {
  id: string;
  name: string;
  model: string;
  assetName: string | null;
  vendor: string | null;
  firmware: string | null;
  connected: boolean;
  lastSeenAt: string | null;
  smartCharging: boolean;
  price: { pricePerKwh: number; currency: string; scope: string } | null;
  chargePointId?: string;
  hasPassword?: boolean;
  serialNumber?: string | null;
  connectors: { connectorId: number; status: string; errorCode: string | null; updatedAt: string }[];
  fault: string | null;
  sessions: EvSession[];
};
export type EvData = { canManage: boolean; ocppUrl: string | null; me: { hasTag: boolean; month: { key: string; sessions: number; energyKwh: number; cost: number | null } }; chargers: EvCharger[] };
export type EvSessionRow = { id: string; charger: string; connectorId: number; user: string | null; idTag: string | null; status: string; startedAt: string; stoppedAt: string | null; energyKwh: number; pricePerKwh: number | null; cost: number | null; currency: string; stopReason: string | null };
export type EvStatement = { month: string; all: boolean; users: { user: string | null; email: string | null; unknownTag: string | null; sessions: number; energyKwh: number; cost: number | null; currency: string }[]; chargers: { charger: string; sessions: number; energyKwh: number; cost: number | null }[] };
export type SmartSettings = { enabled: boolean; siteLimitKw: number; meterDeviceId: string | null; minKw: number; maxKw: number; phases: 1 | 3; voltage: number };
export type EvAdmin = {
  smart: SmartSettings;
  meters: { id: string; label: string }[];
  tariffs: { id: string; scope: "org" | "group" | "charger"; targetId: string | null; pricePerKwh: number; currency: string }[];
  tags: { id: string; idTag: string | null; kind: "app" | "rfid"; label: string | null; userId: string | null; user: string | null; enabled: boolean }[];
  members: { id: string; name: string; email: string }[];
  groups: { id: string; name: string; kind: string }[];
};

export async function evCall<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await apiFetch(`${API_URL}${path}`, { method, headers: body ? { "Content-Type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined });
  const data = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!res.ok) throw new Error(data?.error ?? t("ev.failed", { status: res.status }));
  return data as T;
}

const base = (org: string) => `/api/orgs/${org}/ev`;
export const evQuery = (org: string) => queryOptions({ queryKey: ["ev", org], queryFn: () => evCall<EvData>("GET", base(org)), refetchInterval: 5_000 });
export const evSessionsQuery = (org: string, month: string, all: boolean) =>
  queryOptions({ queryKey: ["ev", org, "sessions", month, all], queryFn: () => evCall<{ month: string; sessions: EvSessionRow[] }>("GET", `${base(org)}/sessions?month=${month}${all ? "&all=1" : ""}`) });
export const evStatementQuery = (org: string, month: string) => queryOptions({ queryKey: ["ev", org, "statement", month], queryFn: () => evCall<EvStatement>("GET", `${base(org)}/statement?month=${month}`) });
export const evAdminQuery = (org: string) => queryOptions({ queryKey: ["ev", org, "admin"], queryFn: () => evCall<EvAdmin>("GET", `${base(org)}/admin`) });
export const evStatementCsv = (org: string, month: string) => `${API_URL}${base(org)}/statement?month=${month}&format=csv`;
export const evPath = base;
