// Render + email a report, and log the delivery (reports.deliveries). Shared by the on-demand
// "send" routes and the scheduler. Uses `db`: the caller has bound the request/job to the org.
import { db } from "../db/client";
import { reportDeliveries, savedReports, type ReportParams, type ReportPeriod, type ReportSelection, type ReportTemplate } from "../db/reports/schema";
import { eq } from "drizzle-orm";
import { sendMail } from "../lib/mail";
import { resolvePeriod } from "./period";
import { asLocale, fmtPeriod, strings } from "./i18n";
import { renderReport } from "./render";
import type { DeviceScope } from "../access/app-view";

type Spec = {
  template: string;
  selection: ReportSelection;
  params?: ReportParams | null;
  period: ReportPeriod;
  periodStart?: string | null;
  periodEnd?: string | null;
  locale?: string | null;
};

export async function deliverReport(
  // scope: what the requester (or, scheduled, the report's author) sees -- D43.
  org: { orgId: string; orgSlug: string; orgName: string; scope?: DeviceScope | null },
  spec: Spec,
  recipients: string[],
  reportId: string | null,
): Promise<{ ok: true; filename: string } | { ok: false; error: string }> {
  const locale = asLocale(spec.locale);
  try {
    const period = resolvePeriod(spec.period, spec.periodStart, spec.periodEnd);
    const out = await renderReport(spec.template, { orgId: org.orgId, orgSlug: org.orgSlug, orgName: org.orgName, scope: org.scope ?? null, selection: spec.selection, params: spec.params ?? {}, period, locale });
    const t = strings(locale);
    const vars = { title: out.title, org: org.orgName, period: fmtPeriod(locale, period.start, period.end) };
    await sendMail(recipients, t("emailReportSubject", vars), t("emailReportBody", vars), {
      attachments: [{ filename: out.filename, content: out.bytes, contentType: out.contentType }],
    });
    await db.insert(reportDeliveries).values({ organizationId: org.orgId, reportId, template: spec.template as ReportTemplate, recipients, ok: true });
    if (reportId) await db.update(savedReports).set({ lastSentAt: new Date() }).where(eq(savedReports.id, reportId));
    return { ok: true, filename: out.filename };
  } catch (err) {
    const error = (err as Error).message;
    await db
      .insert(reportDeliveries)
      .values({ organizationId: org.orgId, reportId, template: spec.template as ReportTemplate, recipients, ok: false, error })
      .catch(() => {});
    return { ok: false, error };
  }
}
