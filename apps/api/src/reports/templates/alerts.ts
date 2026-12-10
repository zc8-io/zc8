// Alert history over the period: totals by severity, alerts per day, and every event.
import { and, asc, eq, gte, lt } from "drizzle-orm";
import { db } from "../../db/client";
import { alertEvents, alertRules } from "../../db/alerts/schema";
import { daysBetween, localDayKey } from "../period";
import { fmtDateTime, fmtNum, fmtPeriod, strings } from "../i18n";
import { ReportDoc } from "../pdf-doc";
import { dayBarTicks } from "../axis";
import { offsetLabel } from "../period";
import type { Sheet } from "../tabular";
import type { RenderInput } from "./types";

const loadEvents = (input: RenderInput) =>
  db
    .select({ e: alertEvents, rule: alertRules.name })
    .from(alertEvents)
    .innerJoin(alertRules, eq(alertRules.id, alertEvents.ruleId))
    .where(and(eq(alertEvents.organizationId, input.orgId), gte(alertEvents.startedAt, input.period.start), lt(alertEvents.startedAt, input.period.end)))
    .orderBy(asc(alertEvents.startedAt));

export async function renderAlerts(input: RenderInput): Promise<Uint8Array> {
  const t = strings(input.locale);
  const L = input.locale;
  const doc = await ReportDoc.create(
    {
      org: input.orgName,
      title: input.params.title || t("alertsTitle"),
      subtitle: `${t("period")}: ${fmtPeriod(L, input.period.start, input.period.end)} · ${t("generated")}: ${fmtDateTime(L, Date.now())}`,
    },
    { left: t("footer"), page: (n, total) => t("page", { n, total }) },
  );
  const events = await loadEvents(input);
  const count = (sev: string) => events.filter((x) => x.e.severity === sev).length;
  doc.boxes([
    { label: t("totalAlerts"), value: String(events.length) },
    { label: t("critical"), value: String(count("critical")) },
    { label: t("warning"), value: String(count("warning")) },
    { label: t("stillOpen"), value: String(events.filter((x) => !x.e.resolvedAt).length) },
  ]);
  if (!events.length) {
    doc.paragraph(t("noData"), { size: 11 });
    return doc.finish();
  }
  const days = daysBetween(input.period.start, input.period.end);
  const perDay = new Map(days.map((d) => [d, 0]));
  for (const x of events) {
    const k = localDayKey(x.e.startedAt.getTime());
    perDay.set(k, (perDay.get(k) ?? 0) + 1);
  }
  doc.barChart({ title: t("alertsPerDay"), xTicks: dayBarTicks(days, L), values: days.map((d) => perDay.get(d) ?? 0), unit: "", fmt: (n) => fmtNum(L, n, 0) });
  const sev = { critical: t("critical"), warning: t("warning"), info: t("info") } as Record<string, string>;
  doc.table(
    [
      { title: t("started"), width: 1.3 },
      { title: t("resolved"), width: 1.3 },
      { title: t("severity"), width: 0.9 },
      { title: t("rule"), width: 1.8 },
      { title: t("message"), width: 3 },
    ],
    events.map((x) => [fmtDateTime(L, x.e.startedAt), x.e.resolvedAt ? fmtDateTime(L, x.e.resolvedAt) : "—", sev[x.e.severity] ?? x.e.severity, x.rule, x.e.message]),
    { size: 7.5 },
  );
  return doc.finish();
}

export async function alertSheets(input: RenderInput): Promise<Sheet[]> {
  const t = strings(input.locale);
  const at = offsetLabel();
  const sev = { critical: t("critical"), warning: t("warning"), info: t("info") } as Record<string, string>;
  const events = await loadEvents(input);
  return [
    {
      name: t("alertsTitle"),
      columns: [
        { title: `${t("started")} (${at})`, kind: "datetime" },
        { title: `${t("resolved")} (${at})`, kind: "datetime" },
        { title: t("severity"), width: 10 },
        { title: t("rule"), width: 28 },
        { title: t("message"), width: 60 },
      ],
      rows: events.map((x) => [x.e.startedAt.getTime(), x.e.resolvedAt?.getTime(), sev[x.e.severity] ?? x.e.severity, x.rule, x.e.message]),
    },
  ];
}
