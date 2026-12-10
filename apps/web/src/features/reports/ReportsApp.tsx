import { useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { BellRing, Download, Droplets, FileSpreadsheet, FileText, Languages, Loader2, Mail, PlugZap, Save, Send, Trash2, Zap } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { adminCall } from "@/lib/admin-api";
import { restaurantsQuery } from "@/lib/api";
import {
  PERIODS,
  REPORT_LOCALES,
  defaultReportLocale,
  deliveriesQuery,
  downloadReport,
  downloadSavedReport,
  reportOptionsQuery,
  resolveSensors,
  saveReport,
  savedReportsQuery,
  sendReport,
  sendSavedReport,
  type Period,
  type ReportLocale,
  type ReportParams,
  type ReportSpec,
  type SavedReport,
  type Selection,
  type Template,
} from "@/lib/reports";
import { fmtDateTime, t } from "@/i18n";
import { SelectionPicker } from "./SelectionPicker";
import PDFGenerator from "./PDFGenerator";

// Reports app (/{org}/reports; DECISIONS.md D22). Build a PDF from a template over any selection of
// assets/devices/sensors and a period; download it, email it, or save it to be emailed on a schedule.
// The PDFs are rendered by the API (apps/api/src/reports), so scheduled emails look identical.

const TEMPLATE_UI: Record<Template, { icon: LucideIcon; types?: string[] }> = {
  energy: { icon: Zap, types: ["energy_a_plus"] },
  water: { icon: Droplets, types: ["pulse_count"] },
  data: { icon: FileSpreadsheet },
  alerts: { icon: BellRing },
  ev: { icon: PlugZap },
};
const input = "rounded border bg-background px-2 py-1.5 text-sm";

// A button's icon, replaced by a spinner while its own action runs.
function BusyIcon({ busy, icon: Icon, className = "size-4" }: { busy: boolean; icon: LucideIcon; className?: string }) {
  return busy ? <Loader2 className={`${className} animate-spin`} aria-hidden /> : <Icon className={className} aria-hidden />;
}
const LANG_LABEL: Record<ReportLocale, string> = { "pt-BR": "PT-BR", en: "EN" };
const emailsOf = (s: string) => s.split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean);

function Card({ title, children, aside }: { title: string; children: ReactNode; aside?: ReactNode }) {
  return (
    <section className="rounded-xl border bg-card p-4 shadow-xs">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold">{title}</h2>
        {aside}
      </div>
      {children}
    </section>
  );
}

export function ReportsApp({ org, initial }: { org: string; initial?: Partial<ReportSpec> }) {
  return (
    <main className="mx-auto flex w-full max-w-6xl flex-col gap-5 p-6 md:p-8">
      <div>
        <h1 className="text-xl font-bold">{t("apps.reports")}</h1>
        <p className="text-sm text-muted-foreground">{t("reports.intro")}</p>
      </div>
      <Builder org={org} initial={initial} />
      <Saved org={org} />
      <Deliveries org={org} />
      <Legacy />
    </main>
  );
}

function Builder({ org, initial }: { org: string; initial?: Partial<ReportSpec> }) {
  const { data: options } = useQuery(reportOptionsQuery(org));
  const queryClient = useQueryClient();
  const [template, setTemplate] = useState<Template>(initial?.template ?? "energy");
  const [selection, setSelection] = useState<Selection>(initial?.selection ?? {});
  const [period, setPeriod] = useState<Period>(initial?.period ?? "last_month");
  const [start, setStart] = useState(initial?.periodStart ?? "");
  const [end, setEnd] = useState(initial?.periodEnd ?? "");
  const [params, setParams] = useState<ReportParams>(initial?.params ?? { currency: "BRL", litersPerPulse: 1 });
  const [emails, setEmails] = useState("");
  const [name, setName] = useState("");
  const [schedule, setSchedule] = useState<SavedReport["schedule"]>("none");
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [reportLocale, setReportLocale] = useState<ReportLocale>(initial?.locale ?? defaultReportLocale());
  const [busy, setBusy] = useState<string | null>(null);

  const spec: ReportSpec = { template, selection, params, period, locale: reportLocale, ...(period === "custom" ? { periodStart: start, periodEnd: end } : {}) };
  const ui = TEMPLATE_UI[template];
  const covered = options ? resolveSensors(options, selection).filter((s) => !ui.types || ui.types.includes(s.type)) : [];
  // Alerts cover the org; the EV statement every charger unless devices/groups narrow it.
  const needsSelection = template !== "alerts" && template !== "ev";
  const ready = (!needsSelection || covered.length > 0) && (period !== "custom" || (start && end));

  const act = useMutation({
    mutationFn: (fn: () => Promise<unknown>) => fn(),
    onMutate: () => setMsg(null),
    onError: (e) => setMsg({ ok: false, text: e instanceof Error ? e.message : String(e) }),
    onSettled: () => {
      setBusy(null);
      return queryClient.invalidateQueries({ queryKey: ["reports", org] });
    },
  });
  const run = (key: string, fn: () => Promise<unknown>) => {
    setBusy(key);
    act.mutate(fn);
  };

  return (
    <Card title={t("reports.newReport")}>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {(Object.keys(TEMPLATE_UI) as Template[]).filter((k) => !options?.templates || options.templates.includes(k)).map((k) => {
          const Icon = TEMPLATE_UI[k].icon;
          return (
            <button
              key={k}
              type="button"
              onClick={() => setTemplate(k)}
              className={`flex items-start gap-3 rounded-lg border p-3 text-left transition-colors ${template === k ? "border-primary bg-accent/50" : "hover:bg-muted/50"}`}
            >
              <Icon className="mt-0.5 size-5 shrink-0 text-primary" />
              <span>
                <span className="block text-sm font-medium">{t(`reports.template.${k}`)}</span>
                <span className="block text-xs text-muted-foreground">{t(`reports.templateHelp.${k}`)}</span>
              </span>
            </button>
          );
        })}
      </div>

      <div className="mt-4 grid gap-4 lg:grid-cols-5">
        <div className="lg:col-span-3">
          {needsSelection ? (
            <>
              <h3 className="mb-2 text-sm font-semibold">{t("reports.what")}</h3>
              {options ? (
                <SelectionPicker options={options} value={selection} onChange={setSelection} typeFilter={ui.types} />
              ) : (
                <p className="text-sm text-muted-foreground">{t("common.loading")}</p>
              )}
              <p className={`mt-2 text-xs ${covered.length ? "text-muted-foreground" : "text-amber-700 dark:text-amber-300"}`}>
                {covered.length
                  ? t(ui.types ? "reports.coversMeters" : "reports.coversSensors", { n: covered.length })
                  : t(ui.types ? "reports.pickMeters" : "reports.pickSomething")}
              </p>
            </>
          ) : (
            <p className="text-sm text-muted-foreground">{t("reports.alertsAll")}</p>
          )}
        </div>

        <div className="flex flex-col gap-3 lg:col-span-2">
          <h3 className="text-sm font-semibold">{t("reports.when")}</h3>
          <select value={period} onChange={(e) => setPeriod(e.target.value as Period)} className={input}>
            {PERIODS.map((p) => (
              <option key={p} value={p}>{t(`reports.period.${p}`)}</option>
            ))}
          </select>
          {period === "custom" && (
            <div className="flex gap-2">
              <input type="date" value={start} onChange={(e) => setStart(e.target.value)} className={`${input} flex-1`} aria-label={t("alerts.from")} />
              <input type="date" value={end} min={start} onChange={(e) => setEnd(e.target.value)} className={`${input} flex-1`} aria-label={t("alerts.to")} />
            </div>
          )}
          <h3 className="mt-1 text-sm font-semibold">{t("reports.options")}</h3>
          <label className="flex flex-col gap-1 text-xs text-muted-foreground">
            <span className="flex items-center gap-1">
              <Languages className="size-3.5" aria-hidden /> {t("reports.language")}
            </span>
            <select value={reportLocale} onChange={(e) => setReportLocale(e.target.value as ReportLocale)} className={input}>
              {REPORT_LOCALES.map((l) => (
                <option key={l.code} value={l.code}>{l.label}</option>
              ))}
            </select>
          </label>
          <input placeholder={t("reports.customTitle")} value={params.title ?? ""} onChange={(e) => setParams({ ...params, title: e.target.value || undefined })} className={input} maxLength={120} />
          {(template === "energy" || template === "water") && (
            <div className="flex gap-2">
              <label className="flex flex-1 flex-col gap-1 text-xs text-muted-foreground">
                {t(template === "energy" ? "reports.tariffKwh" : "reports.tariffM3")}
                <input
                  type="number"
                  min={0}
                  step="any"
                  value={params.tariff ?? ""}
                  onChange={(e) => setParams({ ...params, tariff: e.target.value === "" ? undefined : Number(e.target.value) })}
                  placeholder="0.85"
                  className={input}
                />
              </label>
              <label className="flex w-24 flex-col gap-1 text-xs text-muted-foreground">
                {t("reports.currency")}
                <select value={params.currency ?? "BRL"} onChange={(e) => setParams({ ...params, currency: e.target.value })} className={input}>
                  {["BRL", "USD", "EUR"].map((c) => (
                    <option key={c}>{c}</option>
                  ))}
                </select>
              </label>
            </div>
          )}
          {template === "water" && (
            <label className="flex flex-col gap-1 text-xs text-muted-foreground">
              {t("reports.litersPerPulse")}
              <input type="number" min={0.001} step="any" value={params.litersPerPulse ?? 1} onChange={(e) => setParams({ ...params, litersPerPulse: Number(e.target.value) || 1 })} className={input} />
            </label>
          )}
          {template === "data" && (
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={!!params.includeReadings} onChange={(e) => setParams({ ...params, includeReadings: e.target.checked })} /> {t("reports.includeReadings")}
            </label>
          )}
        </div>
      </div>

      <div className="mt-4 flex flex-col gap-3 border-t pt-4">
        <div className="flex flex-wrap items-center gap-2">
          <Button disabled={!ready || act.isPending} aria-busy={busy === "pdf"} onClick={() => run("pdf", () => downloadReport(org, spec))}>
            <BusyIcon busy={busy === "pdf"} icon={Download} /> {busy === "pdf" ? t("reports.generating") : t("reports.download")}
          </Button>
          <Button variant="outline" disabled={!ready || act.isPending} aria-busy={busy === "csv"} onClick={() => run("csv", () => downloadReport(org, spec, "csv"))} title={t("reports.exportsHint")}>
            <BusyIcon busy={busy === "csv"} icon={FileText} /> {t("reports.downloadCsv")}
          </Button>
          <Button variant="outline" disabled={!ready || act.isPending} aria-busy={busy === "xlsx"} onClick={() => run("xlsx", () => downloadReport(org, spec, "xlsx"))} title={t("reports.exportsHint")}>
            <BusyIcon busy={busy === "xlsx"} icon={FileSpreadsheet} /> {t("reports.downloadXlsx")}
          </Button>
          <input value={emails} onChange={(e) => setEmails(e.target.value)} placeholder={t("reports.emailsPlaceholder")} className={`${input} min-w-64 flex-1`} />
          <Button
            variant="outline"
            disabled={!ready || !emailsOf(emails).length || act.isPending}
            aria-busy={busy === "email"}
            onClick={() => run("email", async () => (await sendReport(org, spec, emailsOf(emails)), setMsg({ ok: true, text: t("reports.sent", { n: emailsOf(emails).length }) })))}
          >
            <BusyIcon busy={busy === "email"} icon={Mail} /> {t("reports.email")}
          </Button>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder={t("reports.saveName")} className={`${input} min-w-48 flex-1`} maxLength={120} />
          <select value={schedule} onChange={(e) => setSchedule(e.target.value as SavedReport["schedule"])} className={input} aria-label={t("reports.schedule")}>
            {(["none", "weekly", "monthly"] as const).map((s) => (
              <option key={s} value={s}>{t(`reports.scheduleOpt.${s}`)}</option>
            ))}
          </select>
          <Button
            variant="outline"
            disabled={!ready || !name.trim() || (schedule !== "none" && !emailsOf(emails).length) || act.isPending}
            aria-busy={busy === "save"}
            onClick={() => run("save", async () => (await saveReport(org, { ...spec, name: name.trim(), schedule, recipients: emailsOf(emails) }), setName(""), setMsg({ ok: true, text: t("reports.saved") })))}
          >
            <BusyIcon busy={busy === "save"} icon={Save} /> {t("common.save")}
          </Button>
        </div>
        {schedule !== "none" && <p className="text-xs text-muted-foreground">{t(`reports.scheduleHelp.${schedule}`)}</p>}
        {msg && <p className={`text-sm ${msg.ok ? "text-emerald-700 dark:text-emerald-400" : "text-destructive"}`}>{msg.text}</p>}
      </div>
    </Card>
  );
}

function Saved({ org }: { org: string }) {
  const { data = [] } = useQuery(savedReportsQuery(org));
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const act = useMutation({
    mutationFn: (fn: () => Promise<unknown>) => fn(),
    onMutate: () => setError(null),
    onError: (e) => setError(e instanceof Error ? e.message : String(e)),
    onSettled: () => {
      setBusy(null);
      return queryClient.invalidateQueries({ queryKey: ["reports", org] });
    },
  });
  const run = (key: string, fn: () => Promise<unknown>) => {
    setBusy(key);
    act.mutate(fn);
  };
  if (!data.length) return null;
  return (
    <Card title={t("reports.savedTitle")}>
      {error && <p className="mb-2 text-sm text-destructive">{error}</p>}
      <ul className="divide-y">
        {data.map((r) => (
          <li key={r.id} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
            <span className="min-w-0">
              <span className="font-medium">{r.name}</span>{" "}
              <span className="text-xs text-muted-foreground">
                {t(`reports.template.${r.template}`)} · {t(`reports.period.${r.period}`)} · {t(`reports.scheduleOpt.${r.schedule}`)} · {LANG_LABEL[r.locale] ?? r.locale}
                {r.recipients.length > 0 && ` · ${r.recipients.join(", ")}`}
                {r.lastSentAt && ` · ${t("reports.lastSent", { date: fmtDateTime(r.lastSentAt) })}`}
              </span>
            </span>
            <span className="flex gap-1">
              {(["pdf", "csv", "xlsx"] as const).map((f) => (
                <Button
                  key={f}
                  size="xs"
                  variant="outline"
                  disabled={act.isPending}
                  aria-busy={busy === `${r.id}:${f}`}
                  onClick={() => run(`${r.id}:${f}`, () => downloadSavedReport(org, r.id, f))}
                >
                  <BusyIcon busy={busy === `${r.id}:${f}`} icon={f === "pdf" ? Download : f === "csv" ? FileText : FileSpreadsheet} className="size-3" /> {f === "xlsx" ? "Excel" : f.toUpperCase()}
                </Button>
              ))}
              <Button size="xs" variant="outline" disabled={act.isPending || !r.recipients.length} aria-busy={busy === `${r.id}:send`} onClick={() => run(`${r.id}:send`, () => sendSavedReport(org, r.id))}>
                <BusyIcon busy={busy === `${r.id}:send`} icon={Send} className="size-3" /> {t("reports.sendNow")}
              </Button>
              {r.schedule !== "none" && (
                <Button size="xs" variant="outline" disabled={act.isPending} onClick={() => act.mutate(() => adminCall("PATCH", `/api/orgs/${org}/reports/saved/${r.id}`, { enabled: !r.enabled }))}>
                  {r.enabled ? t("reports.pause") : t("reports.resume")}
                </Button>
              )}
              <Button
                size="xs"
                variant="ghost"
                aria-label={t("common.delete")}
                disabled={act.isPending}
                onClick={() => confirm(t("reports.deleteConfirm", { name: r.name })) && act.mutate(() => adminCall("DELETE", `/api/orgs/${org}/reports/saved/${r.id}`))}
              >
                <Trash2 className="size-3" />
              </Button>
            </span>
          </li>
        ))}
      </ul>
    </Card>
  );
}

function Deliveries({ org }: { org: string }) {
  const { data = [] } = useQuery(deliveriesQuery(org));
  if (!data.length) return null;
  return (
    <Card title={t("reports.deliveries")}>
      <ul className="divide-y text-sm">
        {data.slice(0, 10).map((d) => (
          <li key={d.id} className="flex flex-wrap justify-between gap-2 py-1.5">
            <span>
              {d.ok ? "✓" : "✗"} {t(`reports.template.${d.template}`)} → {d.recipients.join(", ")}
              {d.error && <span className="text-destructive"> · {d.error}</span>}
            </span>
            <span className="text-xs text-muted-foreground">{fmtDateTime(d.sentAt)}</span>
          </li>
        ))}
      </ul>
    </Card>
  );
}

// The original per-restaurant energy statements (IMT only; legacy endpoints). Hidden elsewhere.
function Legacy() {
  const { data } = useQuery({ ...restaurantsQuery, retry: false });
  if (!data?.data.length) return null;
  return (
    <details className="rounded-xl border bg-card p-4 shadow-xs">
      <summary className="cursor-pointer font-semibold">{t("reports.legacy")}</summary>
      <div className="mt-3">
        {data.data.map((d, i) => (
          <PDFGenerator sensor={d.sensor} key={i} />
        ))}
      </div>
    </details>
  );
}
