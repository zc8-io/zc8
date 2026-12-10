import { queryOptions } from "@tanstack/react-query";
import { API_URL, apiFetch } from "./api";
import { t } from "@/i18n";

// Alerts app API (apps/api/src/routes/alerts.ts; DECISIONS.md D21).

export const OPERATORS = [">", ">=", "<", "<=", "==", "!="] as const;
export const AGGREGATES = ["avg", "min", "max", "sum", "delta", "count", "last"] as const;
export const SEVERITIES = ["info", "warning", "critical"] as const;
export type Severity = (typeof SEVERITIES)[number];

export type AlertRule = {
  id: string;
  name: string;
  mode: "live" | "query" | "agent_offline" | "site";
  enabled: boolean;
  severity: Severity;
  teamId: string | null;
  deviceId: string | null;
  sensorId: string | null;
  // D58: or a group -- fires when any member meets the condition.
  groupId: string | null;
  sensorType: string;
  // agent_offline: the player watched (null = every player of the org; D50).
  playerId: string | null;
  // site (D84): the site watched (null = every site of the org) and what to watch.
  siteId?: string | null;
  siteCheck?: SiteCheck | null;
  aggregate: (typeof AGGREGATES)[number];
  windowMinutes: number;
  compareTo: "threshold" | "previous_window";
  operator: (typeof OPERATORS)[number];
  threshold: number;
  checkEveryMinutes: number;
  cooldownMinutes: number;
  notifyEmails: string[];
  notifyInApp: boolean;
  action: { kind: "command"; deviceId: string; command: string; params?: Record<string, unknown> } | null;
  state: "ok" | "firing";
  lastValue: number | null;
  lastEvaluatedAt: string | null;
  lastFiredAt: string | null;
  lastError: string | null;
};
export type AlertGroup = { id: string; name: string; kind: "device" | "asset" | "sensor" };
export const SITE_CHECKS = ["offline", "backlog", "disk", "update_failed", "drift"] as const;
export type SiteCheck = (typeof SITE_CHECKS)[number];
export type AlertSite = { id: string; name: string; state: "online" | "offline" | null };
export type AlertPlayer = { id: string; name: string; state: "online" | "offline" | null };
export type AlertDevice = { id: string; label: string; assetId: string | null; sensors: { id: string; type: string; label: string }[] };
export type AlertEvent = {
  id: string;
  ruleId: string;
  rule: string;
  sensorType: string;
  deviceId: string | null;
  severity: Severity;
  value: number | null;
  message: string;
  startedAt: string;
  resolvedAt: string | null;
};
export type AlertSummary = {
  bySeverity: { severity: Severity; n: number }[];
  perDay: { day: string; n: number }[];
  topRules: { ruleId: string; rule: string; n: number }[];
  open: number;
};

async function json<T>(res: Response): Promise<T> {
  if (!res.ok) throw new Error(((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? `${res.status}`);
  return res.json() as Promise<T>;
}

export const alertsQuery = (org: string) =>
  queryOptions({
    queryKey: ["alerts", org, "rules"],
    queryFn: async () => json<{ rules: AlertRule[]; devices: AlertDevice[]; players: AlertPlayer[]; groups: AlertGroup[]; sites?: AlertSite[] }>(await apiFetch(`${API_URL}/api/orgs/${org}/alerts`)),
    refetchInterval: 30_000,
  });

export const alertEventsQuery = (org: string, f: { from?: string; to?: string; ruleId?: string; open?: boolean }) =>
  queryOptions({
    queryKey: ["alerts", org, "events", f],
    queryFn: async () => {
      const q = new URLSearchParams();
      if (f.from) q.set("from", f.from);
      if (f.to) q.set("to", f.to);
      if (f.ruleId) q.set("ruleId", f.ruleId);
      if (f.open) q.set("open", "true");
      return json<AlertEvent[]>(await apiFetch(`${API_URL}/api/orgs/${org}/alerts/events?${q}`));
    },
    refetchInterval: 30_000,
  });

export const alertSummaryQuery = (org: string) =>
  queryOptions({
    queryKey: ["alerts", org, "summary"],
    queryFn: async () => json<AlertSummary>(await apiFetch(`${API_URL}/api/orgs/${org}/alerts/summary`)),
    refetchInterval: 60_000,
  });

export type Notification = { id: string; severity: Severity; title: string; body: string; link: string | null; readAt: string | null; createdAt: string; org: string };
export const notificationsQuery = queryOptions({
  queryKey: ["notifications"],
  queryFn: async () => json<{ items: Notification[]; unread: number }>(await apiFetch(`${API_URL}/api/me/notifications`)),
  refetchInterval: 30_000,
});
export async function markNotificationsRead(ids?: string[]) {
  await json(await apiFetch(`${API_URL}/api/me/notifications/read`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(ids ? { ids } : {}) }));
}

export const ALERTS_TABS = ["overview", "rules", "history"] as const;
export type AlertsTab = (typeof ALERTS_TABS)[number];

export function windowLabel(min: number) {
  return min % 1440 === 0 ? t("alerts.days", { n: min / 1440 }) : min % 60 === 0 ? t("alerts.hours", { n: min / 60 }) : t("alerts.minutes", { n: min });
}
