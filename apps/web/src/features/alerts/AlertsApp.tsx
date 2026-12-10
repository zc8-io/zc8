import { useMemo, useState, type ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { BellRing, CheckCircle2, CircleAlert, Download, FileText, Pencil, Play, Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { adminCall } from "@/lib/admin-api";
import { meContextQuery } from "@/lib/me-context";
import { downloadReport } from "@/lib/reports";
import { ALERTS_TABS, alertEventsQuery, alertSummaryQuery, alertsQuery, windowLabel, type AlertEvent, type AlertRule, type AlertsTab, type Severity } from "@/lib/alerts";
import { fmtDateTime, fmtNumber, t } from "@/i18n";
import { RuleForm } from "./RuleForm";

// Alerts app (/{org}/alerts; DECISIONS.md D21): an overview of what is firing and the last 30 days,
// the rules themselves, and the full history (exportable as CSV, or as a PDF via the Reports app).
const TABS = ALERTS_TABS;

const SEV_CLASS: Record<Severity, string> = {
  critical: "bg-destructive/15 text-destructive",
  warning: "bg-amber-500/15 text-amber-700 dark:text-amber-300",
  info: "bg-sky-500/15 text-sky-700 dark:text-sky-300",
};
export function SeverityBadge({ severity }: { severity: Severity }) {
  return <span className={`rounded px-1.5 py-0.5 text-xs font-medium ${SEV_CLASS[severity]}`}>{t(`alerts.severity.${severity}`)}</span>;
}

function Card({ children, className = "" }: { children: ReactNode; className?: string }) {
  return <section className={`rounded-xl border bg-card p-4 shadow-xs ${className}`}>{children}</section>;
}

// only: a new rule limited to these devices (opened from another app's team view, D43).
export function AlertsApp({ org, tab: wanted, only }: { org: string; tab?: AlertsTab; only?: string[] }) {
  const tab = wanted ?? "overview";
  return (
    <main className="mx-auto w-full max-w-6xl p-6 md:p-8">
      <h1 className="flex items-center gap-2 text-xl font-bold">
        <BellRing className="size-5" /> {t("apps.alerts")}
      </h1>
      <p className="mb-5 text-sm text-muted-foreground">{t("alerts.intro")}</p>
      <nav className="mb-6 flex flex-wrap gap-1 border-b" role="tablist">
        {TABS.map((k) => (
          <Link
            key={k}
            to="/$org/alerts"
            params={{ org }}
            search={{ tab: k }}
            role="tab"
            aria-selected={tab === k}
            className={`-mb-px border-b-2 px-3 py-2 text-sm font-medium transition-colors ${
              tab === k ? "border-primary text-foreground" : "border-transparent text-muted-foreground hover:text-foreground"
            }`}
          >
            {t(`alerts.tabs.${k}`)}
          </Link>
        ))}
      </nav>
      {tab === "overview" && <Overview org={org} />}
      {tab === "rules" && <Rules org={org} only={only} />}
      {tab === "history" && <History org={org} />}
    </main>
  );
}

function useAct(org: string) {
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const run = useMutation({
    mutationFn: (fn: () => Promise<unknown>) => fn(),
    onMutate: () => setError(null),
    onError: (e) => setError(e instanceof Error ? e.message : String(e)),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["alerts", org] }),
  });
  return { error, run, busy: run.isPending };
}

function Overview({ org }: { org: string }) {
  const { data: summary } = useQuery(alertSummaryQuery(org));
  const { data: open = [] } = useQuery(alertEventsQuery(org, { open: true }));
  const { run, busy, error } = useAct(org);
  const sev = (s: Severity) => summary?.bySeverity.find((x) => x.severity === s)?.n ?? 0;
  const max = Math.max(1, ...(summary?.perDay.map((d) => d.n) ?? [0]));
  const [now] = useState(() => Date.now());
  const days = useMemo(() => {
    const out: { day: string; n: number }[] = [];
    for (let i = 29; i >= 0; i--) {
      const d = new Date(now - i * 86_400_000).toISOString().slice(0, 10);
      out.push({ day: d, n: summary?.perDay.find((x) => x.day === d)?.n ?? 0 });
    }
    return out;
  }, [summary, now]);

  return (
    <div className="flex flex-col gap-4">
      {error && <div className="rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</div>}
      <div className="grid gap-3 sm:grid-cols-4">
        {[
          { label: t("alerts.openNow"), value: summary?.open ?? 0, tone: (summary?.open ?? 0) > 0 ? "text-destructive" : "" },
          { label: t("alerts.severity.critical"), value: sev("critical"), tone: "" },
          { label: t("alerts.severity.warning"), value: sev("warning"), tone: "" },
          { label: t("alerts.severity.info"), value: sev("info"), tone: "" },
        ].map((c) => (
          <Card key={c.label}>
            <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{c.label}</div>
            <div className={`mt-1 text-3xl font-bold tabular-nums ${c.tone}`}>{c.value}</div>
            {c.label !== t("alerts.openNow") && <div className="text-xs text-muted-foreground">{t("alerts.last30")}</div>}
          </Card>
        ))}
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <h2 className="mb-3 text-sm font-semibold">{t("alerts.perDay")}</h2>
          <div className="flex h-36 items-end gap-[3px]" aria-label={t("alerts.perDay")}>
            {days.map((d) => (
              <div key={d.day} className="group relative flex-1" title={`${d.day}: ${d.n}`}>
                <div className="rounded-t bg-primary/80 transition-colors group-hover:bg-primary" style={{ height: `${(d.n / max) * 100}%`, minHeight: d.n ? 3 : 0 }} />
              </div>
            ))}
          </div>
          <div className="mt-1 flex justify-between text-[10px] text-muted-foreground">
            <span>{days[0]?.day.slice(5)}</span>
            <span>{days.at(-1)?.day.slice(5)}</span>
          </div>
        </Card>
        <Card>
          <h2 className="mb-3 text-sm font-semibold">{t("alerts.topRules")}</h2>
          {summary?.topRules.length ? (
            <ul className="space-y-2 text-sm">
              {summary.topRules.map((r) => (
                <li key={r.ruleId} className="flex justify-between gap-2">
                  <span className="truncate">{r.rule}</span>
                  <span className="tabular-nums text-muted-foreground">{r.n}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-sm text-muted-foreground">{t("alerts.quiet")}</p>
          )}
        </Card>
      </div>

      <Card>
        <h2 className="mb-3 text-sm font-semibold">{t("alerts.firingNow")}</h2>
        {open.length === 0 ? (
          <p className="flex items-center gap-2 text-sm text-emerald-700 dark:text-emerald-400">
            <CheckCircle2 className="size-4" /> {t("alerts.allClear")}
          </p>
        ) : (
          <ul className="divide-y">
            {open.map((e) => (
              <li key={e.id} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
                <span className="flex items-center gap-2">
                  <CircleAlert className="size-4 text-destructive" />
                  <SeverityBadge severity={e.severity} />
                  <span>{e.message}</span>
                </span>
                <span className="flex items-center gap-2 text-xs text-muted-foreground">
                  {t("alerts.since", { date: fmtDateTime(e.startedAt) })}
                  <Button size="xs" variant="outline" disabled={busy} onClick={() => run.mutate(() => adminCall("POST", `/api/orgs/${org}/alerts/events/${e.id}/resolve`))}>
                    {t("alerts.resolve")}
                  </Button>
                </span>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}

function describeRule(r: AlertRule, deviceLabel: string, playerLabel: string, siteLabel = "") {
  if (r.mode === "site") return `${siteLabel} · ${t(`alerts.siteCheck.${r.siteCheck ?? "offline"}`)}${r.siteCheck === "disk" ? ` ≥ ${r.threshold}%` : r.siteCheck === "drift" ? "" : ` · ${windowLabel(r.windowMinutes)}`}`;
  if (r.mode === "agent_offline") return t("alerts.descOffline", { player: playerLabel, window: windowLabel(r.windowMinutes) });
  const cond =
    r.mode === "live"
      ? `${r.sensorType} ${r.operator} ${r.threshold}`
      : r.compareTo === "previous_window"
        ? t("alerts.descChange", { agg: t(`alerts.agg.${r.aggregate}`), type: r.sensorType, window: windowLabel(r.windowMinutes), op: r.operator, threshold: r.threshold })
        : t("alerts.descQuery", { agg: t(`alerts.agg.${r.aggregate}`), type: r.sensorType, window: windowLabel(r.windowMinutes), op: r.operator, threshold: r.threshold });
  return `${deviceLabel} · ${cond}`;
}

function Rules({ org, only }: { org: string; only?: string[] }) {
  const { data } = useQuery(alertsQuery(org));
  const { run, busy, error } = useAct(org);
  const [editing, setEditing] = useState<AlertRule | "new" | null>(only?.length ? "new" : null);
  const [tests, setTests] = useState<Record<string, { message: string | null; met: boolean; error?: string }>>({});
  if (!data) return <p className="text-sm text-muted-foreground">{t("common.loading")}</p>;
  const deviceLabel = (id: string | null) => (id ? (data.devices.find((d) => d.id === id)?.label ?? id.slice(0, 8)) : "—");
  // A group rule (D58) names its group where a device rule names its device.
  const targetLabel = (r: { deviceId: string | null; groupId?: string | null }) => {
    if (!r.groupId) return deviceLabel(r.deviceId);
    const g = (data.groups ?? []).find((x) => x.id === r.groupId);
    return g ? t("alerts.groupTarget", { name: g.name }) : t("alerts.groupTarget", { name: r.groupId.slice(0, 8) });
  };
  const playerLabel = (id: string | null) => (id ? (data.players.find((p) => p.id === id)?.name ?? id.slice(0, 8)) : t("alerts.form.anyPlayer"));

  return (
    <div className="flex flex-col gap-4">
      {error && <div className="rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</div>}
      {editing ? (
        <RuleForm org={org} players={data.players} sites={data.sites ?? []} groups={data.groups ?? []} devices={editing === "new" && only?.length ? data.devices.filter((d) => only.includes(d.id)) : data.devices} rule={editing === "new" ? null : editing} onDone={() => setEditing(null)} />
      ) : (
        <div>
          <Button size="sm" onClick={() => setEditing("new")}>
            <Plus className="size-4" /> {t("alerts.newRule")}
          </Button>
        </div>
      )}
      {data.rules.length === 0 && !editing && (
        <Card>
          <p className="text-sm text-muted-foreground">{t("alerts.noRules")}</p>
        </Card>
      )}
      <ul className="flex flex-col gap-3">
        {data.rules.map((r) => {
          const test = tests[r.id];
          const state = !r.enabled ? "disabled" : r.state;
          return (
            <li key={r.id}>
              <Card className={state === "firing" ? "border-destructive/50" : ""}>
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={`rounded-full px-2 py-0.5 text-xs font-medium ${
                          state === "firing" ? "bg-destructive/15 text-destructive" : state === "ok" ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400" : "bg-muted text-muted-foreground"
                        }`}
                      >
                        {t(`alerts.state.${state}`)}
                      </span>
                      <span className="font-medium">{r.name}</span>
                      <SeverityBadge severity={r.severity} />
                      <span className="rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">{t(`alerts.mode.${r.mode}`)}</span>
                    </div>
                    <p className="mt-1 text-sm text-muted-foreground">{describeRule(r, targetLabel(r), playerLabel(r.playerId), r.siteId ? (data.sites?.find((s) => s.id === r.siteId)?.name ?? r.siteId.slice(0, 8)) : t("alerts.form.anySite"))}</p>
                    <p className="mt-1 text-xs text-muted-foreground">
                      {r.lastEvaluatedAt
                        ? t("alerts.lastChecked", { value: r.lastValue === null ? "—" : fmtNumber(r.lastValue, { maximumFractionDigits: 2 }), date: fmtDateTime(r.lastEvaluatedAt) })
                        : t("alerts.notChecked")}
                      {r.lastError && <span className="text-destructive"> · {r.lastError}</span>}
                    </p>
                    {test && (
                      <p className={`mt-1 text-xs ${test.error ? "text-destructive" : test.met ? "text-amber-700 dark:text-amber-300" : "text-emerald-700 dark:text-emerald-400"}`}>
                        {test.error ?? `${test.met ? t("alerts.wouldFire") : t("alerts.wouldNotFire")} — ${test.message}`}
                      </p>
                    )}
                  </div>
                  <div className="flex shrink-0 flex-wrap gap-1">
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={busy}
                      onClick={() =>
                        run.mutate(async () => {
                          const res = (await adminCall("POST", `/api/orgs/${org}/alerts/rules/${r.id}/test`)) as { message: string | null; met: boolean; error?: string };
                          setTests((x) => ({ ...x, [r.id]: res }));
                        })
                      }
                    >
                      <Play className="size-3" /> {t("alerts.test")}
                    </Button>
                    <Button size="xs" variant="outline" onClick={() => setEditing(r)}>
                      <Pencil className="size-3" /> {t("common.edit")}
                    </Button>
                    <Button size="xs" variant="outline" disabled={busy} onClick={() => run.mutate(() => adminCall("PATCH", `/api/orgs/${org}/alerts/rules/${r.id}`, { enabled: !r.enabled }))}>
                      {r.enabled ? t("alerts.disable") : t("alerts.enable")}
                    </Button>
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={busy}
                      aria-label={t("common.delete")}
                      onClick={() => confirm(t("alerts.deleteConfirm", { name: r.name })) && run.mutate(() => adminCall("DELETE", `/api/orgs/${org}/alerts/rules/${r.id}`))}
                    >
                      <Trash2 className="size-3" />
                    </Button>
                  </div>
                </div>
              </Card>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function csv(events: AlertEvent[]) {
  const esc = (v: unknown) => `"${String(v ?? "").replaceAll('"', '""')}"`;
  const rows = [["started_at", "resolved_at", "severity", "rule", "sensor_type", "value", "message"], ...events.map((e) => [e.startedAt, e.resolvedAt, e.severity, e.rule, e.sensorType, e.value, e.message])];
  const blob = new Blob([rows.map((r) => r.map(esc).join(",")).join("\n")], { type: "text/csv" });
  const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: "alerts.csv" });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

function History({ org }: { org: string }) {
  const [from, setFrom] = useState(() => new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10));
  const [to, setTo] = useState(() => new Date().toISOString().slice(0, 10));
  const [ruleId, setRuleId] = useState("");
  const [openOnly, setOpenOnly] = useState(false);
  const { data: rulesData } = useQuery(alertsQuery(org));
  const { data: me } = useQuery(meContextQuery);
  const hasReports = !!me?.orgs.find((o) => o.slug === org)?.apps.includes("reports");
  const filters = { from: new Date(`${from}T00:00:00`).toISOString(), to: new Date(new Date(`${to}T00:00:00`).getTime() + 86_400_000).toISOString(), ruleId: ruleId || undefined, open: openOnly };
  const { data: events = [], isPending } = useQuery(alertEventsQuery(org, filters));
  const [pdfError, setPdfError] = useState<string | null>(null);
  const input = "rounded border bg-background px-2 py-1.5 text-sm";

  return (
    <Card>
      <div className="mb-4 flex flex-wrap items-end gap-3">
        <label className="flex flex-col gap-1 text-xs text-muted-foreground">
          {t("alerts.from")}
          <input type="date" value={from} max={to} onChange={(e) => setFrom(e.target.value)} className={input} />
        </label>
        <label className="flex flex-col gap-1 text-xs text-muted-foreground">
          {t("alerts.to")}
          <input type="date" value={to} min={from} onChange={(e) => setTo(e.target.value)} className={input} />
        </label>
        <label className="flex flex-col gap-1 text-xs text-muted-foreground">
          {t("alerts.rule")}
          <select value={ruleId} onChange={(e) => setRuleId(e.target.value)} className={input}>
            <option value="">{t("common.all")}</option>
            {rulesData?.rules.map((r) => (
              <option key={r.id} value={r.id}>{r.name}</option>
            ))}
          </select>
        </label>
        <label className="flex items-center gap-2 pb-2 text-sm">
          <input type="checkbox" checked={openOnly} onChange={(e) => setOpenOnly(e.target.checked)} /> {t("alerts.openOnly")}
        </label>
        <div className="ml-auto flex gap-2">
          <Button size="sm" variant="outline" disabled={!events.length} onClick={() => csv(events)}>
            <Download className="size-4" /> CSV
          </Button>
          {hasReports && (
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                setPdfError(null);
                downloadReport(org, { template: "alerts", selection: {}, period: "custom", periodStart: from, periodEnd: to }).catch((e: Error) => setPdfError(e.message));
              }}
            >
              <FileText className="size-4" /> PDF
            </Button>
          )}
        </div>
      </div>
      {pdfError && <p className="mb-2 text-sm text-destructive">{pdfError}</p>}
      {isPending ? (
        <p className="text-sm text-muted-foreground">{t("common.loading")}</p>
      ) : events.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t("alerts.noEvents")}</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs uppercase text-muted-foreground">
                <th className="py-2 pr-3 font-medium">{t("alerts.started")}</th>
                <th className="py-2 pr-3 font-medium">{t("alerts.status")}</th>
                <th className="py-2 pr-3 font-medium">{t("alerts.severityLabel")}</th>
                <th className="py-2 pr-3 font-medium">{t("alerts.rule")}</th>
                <th className="py-2 font-medium">{t("alerts.message")}</th>
              </tr>
            </thead>
            <tbody>
              {events.map((e) => (
                <tr key={e.id} className="border-t align-top">
                  <td className="whitespace-nowrap py-2 pr-3 tabular-nums">{fmtDateTime(e.startedAt)}</td>
                  <td className="whitespace-nowrap py-2 pr-3">
                    {e.resolvedAt ? (
                      <span className="text-muted-foreground">{t("alerts.resolvedAt", { date: fmtDateTime(e.resolvedAt) })}</span>
                    ) : (
                      <span className="font-medium text-destructive">{t("alerts.state.firing")}</span>
                    )}
                  </td>
                  <td className="py-2 pr-3">
                    <SeverityBadge severity={e.severity} />
                  </td>
                  <td className="py-2 pr-3">{e.rule}</td>
                  <td className="py-2 text-muted-foreground">{e.message}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}
