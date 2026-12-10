// Template dispatch: (template, selection, period, params, format) -> file bytes + name + type.
// PDF is the document; csv/xlsx are the same data as tables (src/reports/tabular.ts): CSV = the
// template's first sheet (its readings), XLSX = every sheet.
import { expandGroups } from "../data/groups";
import type { ReportTemplate } from "../db/reports/schema";
import { slugify } from "../lib/slug";
import { localDayKey } from "./period";
import { strings } from "./i18n";
import { ENERGY, WATER, meterBillSheets, renderMeterBill } from "./templates/meter-bill";
import { dataSheets, renderData } from "./templates/data";
import { alertSheets, renderAlerts } from "./templates/alerts";
import { evSheets, renderEv } from "./templates/ev";
import { toCsv, toXlsx, type Sheet } from "./tabular";
import type { RenderInput } from "./templates/types";

export const TEMPLATES = ["energy", "water", "data", "alerts", "ev"] as const satisfies readonly ReportTemplate[];
export const REPORT_FORMATS = ["pdf", "csv", "xlsx"] as const;
export type ReportFormat = (typeof REPORT_FORMATS)[number];

const CONTENT_TYPE: Record<ReportFormat, string> = {
  pdf: "application/pdf",
  csv: "text/csv; charset=utf-8",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};

const sheetsFor = (template: string, input: RenderInput): Promise<Sheet[]> =>
  template === "energy" ? meterBillSheets(ENERGY, input) : template === "water" ? meterBillSheets(WATER, input) : template === "alerts" ? alertSheets(input) : template === "ev" ? evSheets(input) : dataSheets(input);

const pdfFor = (template: string, input: RenderInput): Promise<Uint8Array> =>
  template === "energy" ? renderMeterBill(ENERGY, input) : template === "water" ? renderMeterBill(WATER, input) : template === "alerts" ? renderAlerts(input) : template === "ev" ? renderEv(input) : renderData(input);

export async function renderReport(
  template: string,
  input: RenderInput,
  format: ReportFormat = "pdf",
): Promise<{ bytes: Uint8Array; filename: string; title: string; contentType: string }> {
  // Groups (D58) become their current members here, so a saved/scheduled report follows the group.
  input = { ...input, selection: await expandGroups(input.orgId, input.selection) };
  const t = strings(input.locale);
  const title =
    input.params.title ||
    { energy: t("energyTitle"), water: t("waterTitle"), data: t("dataTitle"), alerts: t("alertsTitle"), ev: t("evTitle") }[template] ||
    template;
  const bytes =
    format === "pdf" ? await pdfFor(template, input) : format === "csv" ? toCsv((await sheetsFor(template, input))[0]!) : toXlsx(await sheetsFor(template, input));
  const filename = `${slugify(`${input.orgSlug}-${title}`)}-${localDayKey(input.period.start.getTime())}_${localDayKey(input.period.end.getTime() - 1)}.${format}`;
  return { bytes, filename, title, contentType: CONTENT_TYPE[format] };
}
