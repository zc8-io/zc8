import { queryOptions } from "@tanstack/react-query";
import { API_URL, apiFetch } from "./api";
import { locale } from "@/i18n";

// Reports app API (apps/api/src/routes/report-builder.ts; DECISIONS.md D22).

export const TEMPLATES = ["energy", "water", "data", "alerts", "ev"] as const;
export type Template = (typeof TEMPLATES)[number];
export const PERIODS = ["last_7_days", "last_30_days", "this_month", "last_month", "custom"] as const;
export type Period = (typeof PERIODS)[number];
// groups (D58): device/asset/sensor groups -- the server expands them into their members when it renders.
export type Selection = { assets?: string[]; devices?: string[]; sensors?: string[]; groups?: string[] };
export type ReportParams = { title?: string; tariff?: number; currency?: string; litersPerPulse?: number; sensorTypes?: string[]; includeReadings?: boolean };
// The language (labels + number/date formats) the API renders the report in -- chosen per report,
// independent of the UI language (defaults to it). Saved reports keep theirs for scheduled emails.
export const REPORT_LOCALES = [
  { code: "pt-BR", label: "Português (Brasil)" },
  { code: "en", label: "English" },
] as const;
export type ReportLocale = (typeof REPORT_LOCALES)[number]["code"];
export const defaultReportLocale = (): ReportLocale => (locale === "pt-BR" ? "pt-BR" : "en");
export type ReportSpec = {
  template: Template;
  selection: Selection;
  params?: ReportParams;
  period: Period;
  periodStart?: string | null;
  periodEnd?: string | null;
  locale?: ReportLocale;
};
export type SavedReport = ReportSpec & {
  locale: ReportLocale;
  id: string;
  name: string;
  schedule: "none" | "weekly" | "monthly";
  recipients: string[];
  enabled: boolean;
  lastSentAt: string | null;
  createdAt: string;
};
export type ReportOptions = {
  // The templates this user may run (the EV statement is for xEV Charging managers, D60).
  templates?: string[];
  assets: { id: string; name: string }[];
  devices: { id: string; label: string; assetId: string | null; search?: string }[];
  sensors: { id: string; label: string; type: string; deviceId: string; assetId: string | null; search?: string }[];
  // D58: groups the user may pick, with their current members.
  groups?: { id: string; name: string; kind: "device" | "asset" | "sensor"; assets?: string[]; devices?: string[]; sensors?: string[] }[];
};
export type Delivery = { id: string; reportId: string | null; template: Template; recipients: string[]; ok: boolean; error: string | null; sentAt: string };

async function json<T>(res: Response): Promise<T> {
  if (!res.ok) throw new Error(((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? `${res.status}`);
  return res.json() as Promise<T>;
}
const post = (path: string, body: unknown) =>
  apiFetch(`${API_URL}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

export const reportOptionsQuery = (org: string) =>
  queryOptions({
    queryKey: ["reports", org, "options"],
    queryFn: async () => json<ReportOptions>(await apiFetch(`${API_URL}/api/orgs/${org}/reports/options`)),
    staleTime: 60_000,
  });
export const savedReportsQuery = (org: string) =>
  queryOptions({ queryKey: ["reports", org, "saved"], queryFn: async () => json<SavedReport[]>(await apiFetch(`${API_URL}/api/orgs/${org}/reports/saved`)) });
export const deliveriesQuery = (org: string) =>
  queryOptions({ queryKey: ["reports", org, "deliveries"], queryFn: async () => json<Delivery[]>(await apiFetch(`${API_URL}/api/orgs/${org}/reports/deliveries`)) });

// Save the file the API renders (its Content-Disposition names the file).
async function download(res: Response, fallback: string) {
  if (!res.ok) throw new Error(((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? `${res.status}`);
  const name = /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "")?.[1] ?? fallback;
  const url = URL.createObjectURL(await res.blob());
  const a = Object.assign(document.createElement("a"), { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

// pdf = the document; csv = its readings table; xlsx = every table (readings, meters, daily...).
export type ReportFormat = "pdf" | "csv" | "xlsx";
export const downloadReport = async (org: string, spec: ReportSpec, format: ReportFormat = "pdf") =>
  download(await post(`/api/orgs/${org}/reports/render`, { locale: defaultReportLocale(), ...spec, format }), `report.${format}`);
export const downloadSavedReport = async (org: string, id: string, format: ReportFormat = "pdf") =>
  download(await post(`/api/orgs/${org}/reports/saved/${id}/render`, { format }), `report.${format}`);
export const sendReport = async (org: string, spec: ReportSpec, recipients: string[]) =>
  json(await post(`/api/orgs/${org}/reports/send`, { locale: defaultReportLocale(), ...spec, recipients }));
export const sendSavedReport = async (org: string, id: string) => json(await post(`/api/orgs/${org}/reports/saved/${id}/send`, {}));
export const saveReport = async (org: string, body: ReportSpec & { name: string; schedule: SavedReport["schedule"]; recipients: string[] }) =>
  json<SavedReport>(await post(`/api/orgs/${org}/reports/saved`, { locale: defaultReportLocale(), ...body }));

// Client-side mirror of apps/api/src/data/registry.ts resolveSelection (for the "N sensors" preview).
export function resolveSensors(o: ReportOptions, sel: Selection) {
  const groups = (o.groups ?? []).filter((g) => sel.groups?.includes(g.id));
  const a = new Set([...(sel.assets ?? []), ...groups.flatMap((g) => g.assets ?? [])]);
  const d = new Set([...(sel.devices ?? []), ...groups.flatMap((g) => g.devices ?? [])]);
  const s = new Set([...(sel.sensors ?? []), ...groups.flatMap((g) => g.sensors ?? [])]);
  return o.sensors.filter((x) => s.has(x.id) || d.has(x.deviceId) || (x.assetId !== null && a.has(x.assetId)));
}

