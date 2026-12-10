import type { ReportParams, ReportSelection } from "../../db/reports/schema";
import type { ResolvedPeriod } from "../period";
import type { ReportLocale } from "../i18n";
import type { DeviceScope } from "../../access/app-view";

export type RenderInput = {
  orgId: string;
  orgSlug: string;
  orgName: string;
  selection: ReportSelection;
  params: ReportParams;
  period: ResolvedPeriod;
  locale: ReportLocale;
  // What the requester sees (D43): devices restricted to other teams never enter their report.
  // Scheduled runs use the report author's (src/access/app-view.ts userDeviceScope).
  scope?: DeviceScope | null;
};
