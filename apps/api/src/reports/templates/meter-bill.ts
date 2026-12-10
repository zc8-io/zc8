// Energy and water usage statements: one line per meter (a cumulative counter sensor) with its
// readings at the start and end of the period, consumption and estimated cost, plus daily totals.
// The layout follows a utility bill: totals up top, the per-meter table, then the daily chart.
import { listOrgSensors, resolveSelection } from "../../data/registry";
import { readSensors, type Point } from "../../data/series";
import { daysBetween, localDayKey, offsetLabel } from "../period";
import { fmtDate, fmtDateTime, fmtMoney, fmtNum, fmtPeriod, strings } from "../i18n";
import { ReportDoc } from "../pdf-doc";
import { dayBarTicks, timeTicks } from "../axis";
import type { Sheet } from "../tabular";
import type { SensorRef } from "../../data/registry";
import type { RenderInput } from "./types";

type Kind = {
  title: "energyTitle" | "waterTitle";
  sensorTypes: string[];
  unit: string;
  // Raw counter value -> billed unit (kWh as-is; pulses -> m³ by liters per pulse).
  convert: (raw: number, input: RenderInput) => number;
  digits: number;
};

export const ENERGY: Kind = { title: "energyTitle", sensorTypes: ["energy_a_plus"], unit: "kWh", convert: (v) => v, digits: 1 };
export const WATER: Kind = {
  title: "waterTitle",
  sensorTypes: ["pulse_count"],
  unit: "m³",
  convert: (v, i) => (v * (i.params.litersPerPulse ?? 1)) / 1000,
  digits: 3,
};

// Sum of increases only: a counter that resets (device swap, overflow) doesn't produce a negative bill.
export function usage(points: Point[]) {
  let total = 0;
  const byDay = new Map<string, number>();
  for (let i = 1; i < points.length; i++) {
    const d = points[i]!.v - points[i - 1]!.v;
    if (d > 0) {
      total += d;
      const k = localDayKey(points[i]!.t);
      byDay.set(k, (byDay.get(k) ?? 0) + d);
    }
  }
  return { total, byDay };
}

// Running total of increases over time (same rule as usage): the accumulated-consumption curve.
export function accumulate(points: Point[]): Point[] {
  let acc = 0;
  return points.map((p, i) => {
    const d = i ? p.v - points[i - 1]!.v : 0;
    if (d > 0) acc += d;
    return { t: p.t, v: acc };
  });
}

type MeterRow = { m: SensorRef; pts: Point[]; total: number; byDay: Map<string, number> };
type MeterBill = { meters: MeterRow[]; days: string[]; daily: Map<string, number>; total: number; tariff: number | null; currency: string; failed: Map<string, string> };

// Everything both outputs (PDF, spreadsheets) need; null when the selection has no meters.
async function loadMeterBill(kind: Kind, input: RenderInput): Promise<MeterBill | null> {
  const { sensors } = await listOrgSensors(input.orgId, input.scope);
  const meters = resolveSelection(sensors, input.selection).filter((s) => kind.sensorTypes.includes(s.sensorType));
  if (!meters.length) return null;
  const failed = new Map<string, string>();
  const history = await readSensors(input.orgSlug, meters, input.period.start, input.period.end, failed);
  const days = daysBetween(input.period.start, input.period.end);
  const daily = new Map(days.map((d) => [d, 0]));
  const rows = meters.map((m) => {
    const pts = (history.get(m.sensorId) ?? []).map((p) => ({ t: p.t, v: kind.convert(p.v, input) }));
    const u = usage(pts);
    for (const [d, v] of u.byDay) daily.set(d, (daily.get(d) ?? 0) + v);
    return { m, pts, total: u.total, byDay: u.byDay };
  });
  return {
    meters: rows,
    days,
    daily,
    total: rows.reduce((a, r) => a + r.total, 0),
    tariff: input.params.tariff && input.params.tariff > 0 ? input.params.tariff : null,
    currency: input.params.currency || "BRL",
    failed,
  };
}

// Counter differences carry float noise (6985 - 6984.88 = 0.11999999999989086).
const r6 = (n: number) => Math.round(n * 1e6) / 1e6;
const meterName = (m: SensorRef) => m.assetName ?? m.deviceModel.toUpperCase();
const MAX_ACC_LINES = 5;

export async function renderMeterBill(kind: Kind, input: RenderInput): Promise<Uint8Array> {
  const t = strings(input.locale);
  const L = input.locale;
  const title = input.params.title || t(kind.title);
  const doc = await ReportDoc.create(
    { org: input.orgName, title, subtitle: `${t("period")}: ${fmtPeriod(L, input.period.start, input.period.end)} · ${t("generated")}: ${fmtDateTime(L, Date.now())}` },
    { left: t("footer"), page: (n, total) => t("page", { n, total }) },
  );
  const bill = await loadMeterBill(kind, input);
  if (!bill) {
    doc.paragraph(t("noSensors", { types: kind.sensorTypes.join(", ") }), { size: 11 });
    return doc.finish();
  }
  const { tariff, currency, days, daily, total } = bill;

  doc.boxes([
    { label: t("totalConsumption"), value: `${fmtNum(L, total, kind.digits)} ${kind.unit}` },
    { label: t("estimatedCost"), value: tariff ? fmtMoney(L, total * tariff, currency) : "—" },
    { label: t("meters"), value: String(bill.meters.length) },
    { label: t("days"), value: String(days.length) },
  ]);
  if (bill.failed.size) doc.paragraph(t("readFailed", { n: bill.failed.size, error: [...bill.failed.values()][0]! }), { warn: true, size: 9 });

  doc.heading(t("meters"));
  doc.table(
    [
      { title: t("meter"), width: 2 },
      { title: t("devEui"), width: 1.75, fit: "shrink" },
      { title: t("previousReading"), width: 1.55, align: "right" },
      { title: t("currentReading"), width: 1.55, align: "right" },
      { title: `${t("consumption")} (${kind.unit})`, width: 1.25, align: "right" },
      { title: t("cost"), width: 1.1, align: "right" },
    ],
    bill.meters.map((r) => {
      const first = r.pts[0];
      const last = r.pts.at(-1);
      return [
        meterName(r.m),
        r.m.deviceIdentifier,
        first ? `${fmtNum(L, first.v, kind.digits)} · ${fmtDate(L, first.t)}` : "—",
        last ? `${fmtNum(L, last.v, kind.digits)} · ${fmtDate(L, last.t)}` : "—",
        first ? fmtNum(L, r.total, kind.digits) : "—",
        tariff && first ? fmtMoney(L, r.total * tariff, currency) : "—",
      ];
    }),
  );

  // Charts start at the first day any meter has a reading (no empty lead-in before a meter existed).
  const firstAt = Math.min(...bill.meters.map((r) => r.pts[0]?.t ?? Infinity));
  const chartDays = Number.isFinite(firstAt) ? days.filter((d) => d >= localDayKey(firstAt)) : days;
  doc.barChart({
    title: `${t("dailyConsumption")} (${kind.unit})`,
    xTicks: dayBarTicks(chartDays, L),
    values: chartDays.map((d) => daily.get(d) ?? 0),
    unit: kind.unit,
    fmt: (n) => fmtNum(L, n, n < 10 ? 1 : 0),
  });

  // Accumulated consumption: the total (every meter's increases merged in time order) plus each
  // meter's own curve when there are few enough to tell apart.
  const withData = bill.meters.filter((r) => r.pts.length > 1);
  if (withData.length) {
    const deltas = withData.flatMap((r) => r.pts.slice(1).map((p, i) => ({ t: p.t, d: Math.max(0, p.v - r.pts[i]!.v) }))).sort((a, b) => a.t - b.t);
    let acc = 0;
    const totalCurve = [{ t: Math.min(...withData.map((r) => r.pts[0]!.t)), v: 0 }, ...deltas.map((x) => ({ t: x.t, v: (acc += x.d) }))];
    const series = [
      ...(withData.length > 1 ? [{ name: t("total"), points: totalCurve }] : []),
      ...(withData.length <= MAX_ACC_LINES ? withData.map((r) => ({ name: `${meterName(r.m)} · ${r.m.deviceIdentifier}`, points: accumulate(r.pts) })) : []),
    ];
    doc.lineChart({
      title: `${t("accumulatedConsumption")} (${kind.unit})`,
      series: series.length ? series : [{ name: t("total"), points: totalCurve }],
      unit: kind.unit,
      fmt: (n) => fmtNum(L, n, n < 10 ? 1 : 0),
      xTicks: timeTicks(L),
    });
  }

  doc.paragraph(tariff ? t("tariffNote", { tariff: fmtMoney(L, tariff, currency), unit: kind.unit }) : t("noTariff"));
  return doc.finish();
}

// Spreadsheets: Readings first (the CSV) -- every reading with its increment and the meter's
// running total, so the accumulated curve can be rebuilt anywhere -- then Meters and Daily.
export async function meterBillSheets(kind: Kind, input: RenderInput): Promise<Sheet[]> {
  const t = strings(input.locale);
  const bill = await loadMeterBill(kind, input);
  const at = `${t("time")} (${offsetLabel()})`;
  const readings: Sheet = {
    name: t("readings"),
    columns: [
      { title: at, kind: "datetime" },
      { title: t("meter") },
      { title: t("model") },
      { title: t("devEui"), width: 22 },
      { title: `${t("currentReading")} (${kind.unit})`, kind: "number" },
      { title: `${t("increment")} (${kind.unit})`, kind: "number" },
      { title: `${t("accumulated")} (${kind.unit})`, kind: "number" },
      { title: t("sensorId"), width: 38 },
      { title: t("deviceUuid"), width: 38 },
    ],
    rows: [],
  };
  if (!bill) return [readings];
  if (bill.failed.size) throw new Error(t("readFailed", { n: bill.failed.size, error: [...bill.failed.values()][0]! }));
  for (const r of bill.meters) {
    const acc = accumulate(r.pts);
    r.pts.forEach((p, i) => {
      const d = i ? p.v - r.pts[i - 1]!.v : null;
      readings.rows.push([p.t, meterName(r.m), r.m.deviceModel, r.m.deviceIdentifier, p.v, d === null ? null : r6(Math.max(0, d)), r6(acc[i]!.v), r.m.sensorId, r.m.deviceId]);
    });
  }
  readings.rows.sort((a, b) => (a[0] as number) - (b[0] as number));

  const meters: Sheet = {
    name: t("meters"),
    columns: [
      { title: t("meter") },
      { title: t("model") },
      { title: t("devEui"), width: 22 },
      { title: `${t("previousReading")} (${kind.unit})`, kind: "number" },
      { title: `${t("previousReading")} — ${at}`, kind: "datetime" },
      { title: `${t("currentReading")} (${kind.unit})`, kind: "number" },
      { title: `${t("currentReading")} — ${at}`, kind: "datetime" },
      { title: `${t("consumption")} (${kind.unit})`, kind: "number" },
      { title: `${t("cost")} (${bill.currency})`, kind: "number" },
      { title: t("sensorId"), width: 38 },
    ],
    rows: bill.meters.map((r) => [
      meterName(r.m),
      r.m.deviceModel,
      r.m.deviceIdentifier,
      r.pts[0]?.v,
      r.pts[0]?.t,
      r.pts.at(-1)?.v,
      r.pts.at(-1)?.t,
      r.pts.length ? r6(r.total) : null,
      bill.tariff && r.pts.length ? Math.round(r.total * bill.tariff * 100) / 100 : null,
      r.m.sensorId,
    ]),
  };

  // One column per meter (its DevEUI/ID in the header keeps same-named assets apart).
  let acc = 0;
  const daily: Sheet = {
    name: t("dailyConsumption"),
    columns: [
      { title: t("day"), width: 12 },
      ...bill.meters.map((r) => ({ title: `${meterName(r.m)} · ${r.m.deviceIdentifier} (${kind.unit})`, kind: "number" as const })),
      { title: `${t("total")} (${kind.unit})`, kind: "number" },
      { title: `${t("accumulated")} (${kind.unit})`, kind: "number" },
    ],
    rows: bill.days.map((d) => {
      const v = bill.daily.get(d) ?? 0;
      acc += v;
      return [d, ...bill.meters.map((r) => r6(r.byDay.get(d) ?? 0)), r6(v), r6(acc)];
    }),
  };
  return [readings, meters, daily];
}
