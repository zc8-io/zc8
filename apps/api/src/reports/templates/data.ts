// Generic data export, laid out like the usage statements (meter-bill.ts): totals up top, the
// per-sensor table, then one section per sensor type -- figures in boxes and a daily chart:
//   level sensors (current, voltage, temperature, water level...): each day's min-max band with its
//     average (one sensor) or each sensor's daily average (several), then the readings line
//     (spans under 3 days: the readings line only)
//   counters (energy_*, pulse_count): daily increase bars + the accumulated curve, as the statements
// Optionally the raw readings. A sensor whose history couldn't be read is reported, never shown as
// "no readings".
import { metricFor } from "@zc8/assets/metrics";
import { listOrgSensors, resolveSelection, type SensorRef } from "../../data/registry";
import { readSensors, type Point } from "../../data/series";
import { fmtDate, fmtDateTime, fmtNum, fmtPeriod, strings } from "../i18n";
import { BLOCK_H, ReportDoc } from "../pdf-doc";
import { dayBarTicks, timeTicks } from "../axis";
import { daysBetween, localDayKey, localMidnightUtc, localParts, offsetLabel } from "../period";
import { accumulate, usage } from "./meter-bill";
import type { Sheet } from "../tabular";
import type { RenderInput } from "./types";

const MAX_READINGS = 3000;
const MAX_LINES_PER_CHART = 6;
const DAY = 86_400_000;

// Counters only grow: their story is the increase per day, not the raw value.
export const isCounter = (type: string) => metricFor(type).mode === "cumulative" || /^energy_|_count$/.test(type);

async function loadData(input: RenderInput) {
  const { sensors } = await listOrgSensors(input.orgId, input.scope);
  let chosen = resolveSelection(sensors, input.selection);
  if (input.params.sensorTypes?.length) chosen = chosen.filter((s) => input.params.sensorTypes!.includes(s.sensorType));
  const failed = new Map<string, string>();
  const history = chosen.length ? await readSensors(input.orgSlug, chosen, input.period.start, input.period.end, failed) : new Map<string, Point[]>();
  return { chosen, history, failed };
}

const stats = (pts: Point[]) => {
  let lo = Infinity;
  let hi = -Infinity;
  let sum = 0;
  for (const p of pts) {
    if (p.v < lo) lo = p.v;
    if (p.v > hi) hi = p.v;
    sum += p.v;
  }
  return { lo, hi, avg: sum / pts.length, last: pts.at(-1)!.v };
};

function byDay(pts: Point[]) {
  const out = new Map<string, Point[]>();
  for (const p of pts) {
    const k = localDayKey(p.t);
    const list = out.get(k);
    if (list) list.push(p);
    else out.set(k, [p]);
  }
  return out;
}

// The height of one sensor type's section as renderData draws it (mirror its branches).
function sectionHeight(type: string, series: Point[][], span: number): number {
  const lines = (n: number) => {
    let h = 0;
    for (let i = 0; i < n; i += MAX_LINES_PER_CHART) h += BLOCK_H.line(Math.min(MAX_LINES_PER_CHART, n - i));
    return h;
  };
  const n = series.length;
  const top = BLOCK_H.heading + (n === 1 || isCounter(type) ? BLOCK_H.boxes : 0);
  if (isCounter(type)) {
    const grows = series.some((p) => usage(p).total > 0);
    return top + (grows ? BLOCK_H.bar + lines(n) : BLOCK_H.paragraph);
  }
  if (series.every((p) => p.every((x) => x.v === p[0]!.v))) return top + BLOCK_H.paragraph;
  return top + (span >= 3 * DAY ? (n === 1 ? BLOCK_H.range : lines(n)) : 0) + lines(n);
}

export async function renderData(input: RenderInput): Promise<Uint8Array> {
  const t = strings(input.locale);
  const L = input.locale;
  const doc = await ReportDoc.create(
    {
      org: input.orgName,
      title: input.params.title || t("dataTitle"),
      subtitle: `${t("period")}: ${fmtPeriod(L, input.period.start, input.period.end)} · ${t("generated")}: ${fmtDateTime(L, Date.now())}`,
    },
    { left: t("footer"), page: (n, total) => t("page", { n, total }) },
  );

  const { chosen, history, failed } = await loadData(input);
  if (!chosen.length) {
    doc.paragraph(t("noSensors", { types: input.params.sensorTypes?.join(", ") || "*" }), { size: 11 });
    return doc.finish();
  }
  const ptsOf = (s: SensorRef) => history.get(s.sensorId) ?? [];
  const unit = (type: string) => metricFor(type).unit;
  // Fewer decimals as values grow, so a counter's 188432 kWh fits a box or a table cell.
  const withUnit = (type: string, n: number, digits = 2) => `${fmtNum(L, n, Math.abs(n) >= 1000 ? 0 : Math.abs(n) >= 100 ? Math.min(digits, 1) : digits)}${unit(type) ? ` ${unit(type)}` : ""}`;
  const name = (s: SensorRef) => `${s.assetName ?? s.deviceModel.toUpperCase()} · ${s.sensorName || s.sensorType}`;
  const days = daysBetween(input.period.start, input.period.end);
  const empty = chosen.filter((s) => !ptsOf(s).length && !failed.has(s.sensorId));

  doc.boxes([
    { label: t("sensors"), value: String(chosen.length) },
    { label: t("readings"), value: fmtNum(L, chosen.reduce((a, s) => a + ptsOf(s).length, 0), 0) },
    { label: t("days"), value: String(days.length) },
    { label: t("withoutReadings"), value: String(empty.length + failed.size) },
  ]);
  if (failed.size) {
    const [first] = failed.values();
    doc.paragraph(t("readFailed", { n: failed.size, error: first! }), { warn: true, size: 9 });
  }

  doc.heading(t("sensors"));
  doc.table(
    [
      { title: t("sensor"), width: 2.3 },
      { title: t("devEui"), width: 1.6, fit: "shrink" },
      { title: t("readings"), width: 0.8, align: "right" },
      { title: t("min"), width: 1, align: "right", fit: "shrink" },
      { title: t("avg"), width: 1, align: "right", fit: "shrink" },
      { title: t("max"), width: 1, align: "right", fit: "shrink" },
      { title: t("last"), width: 1.9, align: "right", fit: "shrink" },
    ],
    chosen.map((s) => {
      const pts = ptsOf(s);
      if (!pts.length) return [name(s), s.deviceIdentifier, failed.has(s.sensorId) ? "!" : "0", "—", "—", "—", "—"];
      const st = stats(pts);
      return [name(s), s.deviceIdentifier, fmtNum(L, pts.length, 0), withUnit(s.sensorType, st.lo), withUnit(s.sensorType, st.avg), withUnit(s.sensorType, st.hi), `${withUnit(s.sensorType, st.last)} · ${fmtDate(L, pts.at(-1)!.t)}`];
    }),
  );
  if (empty.length) doc.paragraph(t("noReadingsFor", { list: empty.map(name).join("; ") }));

  const byType = new Map<string, SensorRef[]>();
  for (const s of chosen) if (ptsOf(s).length) byType.set(s.sensorType, [...(byType.get(s.sensorType) ?? []), s]);
  for (const [type, list] of byType) {
    const m = metricFor(type);
    const u = m.unit;
    const fmt = (n: number) => fmtNum(L, n, Math.abs(n) >= 1000 ? 0 : Math.abs(n) < 10 ? Math.min(2, m.digits) : Math.min(1, m.digits));
    // Charts start at the first day with a reading (no empty lead-in before a sensor existed).
    const firstAt = Math.min(...list.map((s) => ptsOf(s)[0]!.t));
    const chartDays = days.filter((d) => d >= localDayKey(firstAt));
    const lastAt = Math.max(...list.map((s) => ptsOf(s).at(-1)!.t));
    doc.keepTogether(sectionHeight(type, list.map((s) => ptsOf(s)), lastAt - firstAt)); // one section, one page
    doc.heading(`${m.label === type ? type : `${m.label} · ${type}`}${u ? ` (${u})` : ""}`);

    if (isCounter(type)) {
      const daily = new Map(chartDays.map((d) => [d, 0]));
      let total = 0;
      for (const s of list) {
        const use = usage(ptsOf(s));
        total += use.total;
        for (const [d, v] of use.byDay) daily.set(d, (daily.get(d) ?? 0) + v);
      }
      const one = list.length === 1 ? ptsOf(list[0]!) : null;
      doc.boxes([
        { label: t("increase"), value: withUnit(type, total, m.digits) },
        { label: t("previousReading"), value: one ? withUnit(type, one[0]!.v, m.digits) : "—" },
        { label: t("currentReading"), value: one ? withUnit(type, one.at(-1)!.v, m.digits) : "—" },
        { label: t("sensors"), value: String(list.length) },
      ]);
      if (total === 0) {
        // Flat, or a counter that runs downward (some meters report exported energy negative): no
        // increase to chart, and which way it "should" count isn't ours to guess.
        doc.paragraph(t("noIncrease", { list: list.map((s) => `${name(s)}: ${withUnit(type, ptsOf(s)[0]!.v, m.digits)} -> ${withUnit(type, ptsOf(s).at(-1)!.v, m.digits)}`).join("; ") }));
        continue;
      }
      doc.barChart({ title: `${t("dailyIncrease")}${u ? ` (${u})` : ""}`, values: chartDays.map((d) => daily.get(d) ?? 0), unit: u, fmt, xTicks: dayBarTicks(chartDays, L) });
      for (let i = 0; i < list.length; i += MAX_LINES_PER_CHART) {
        const part = list.slice(i, i + MAX_LINES_PER_CHART);
        doc.lineChart({ title: `${t("accumulated")}${u ? ` (${u})` : ""}`, series: part.map((s) => ({ name: name(s), points: accumulate(ptsOf(s)) })), unit: u, fmt, xTicks: timeTicks(L) });
      }
      continue;
    }

    if (list.length === 1) {
      const st = stats(ptsOf(list[0]!));
      doc.boxes([
        { label: t("min"), value: withUnit(type, st.lo) },
        { label: t("avg"), value: withUnit(type, st.avg) },
        { label: t("max"), value: withUnit(type, st.hi) },
        { label: t("last"), value: withUnit(type, st.last) },
      ]);
    }
    // Never changed in the period (a stuck or saturated sensor, an always-on flag): the figures say it all.
    const constant = list.every((s) => {
      const st = stats(ptsOf(s));
      return st.lo === st.hi;
    });
    if (constant) {
      doc.paragraph(t("constantValue", { list: list.map((s) => `${name(s)} = ${withUnit(type, ptsOf(s)[0]!.v)}`).join("; ") }));
      continue;
    }
    if (lastAt - firstAt >= 3 * DAY && list.length === 1) {
      // The daily shape: each day's min-max band with its average.
      const perDay = byDay(ptsOf(list[0]!));
      doc.rangeChart({
        title: t("dailyRange"),
        values: chartDays.map((d) => {
          const p = perDay.get(d);
          return p ? stats(p) : null;
        }),
        unit: u,
        fmt,
        xTicks: dayBarTicks(chartDays, L),
        legend: { range: t("dailyMinMax"), avg: t("dailyAvg") },
      });
    } else if (lastAt - firstAt >= 3 * DAY) {
      // Several sensors: one daily-average line each (a point at each local noon).
      for (let i = 0; i < list.length; i += MAX_LINES_PER_CHART) {
        const part = list.slice(i, i + MAX_LINES_PER_CHART);
        const series = part.map((s) => ({
          name: name(s),
          points: [...byDay(ptsOf(s))].map(([, p]) => {
            const lp = localParts(p[0]!.t);
            return { t: localMidnightUtc(lp.y, lp.m, lp.d).getTime() + DAY / 2, v: stats(p).avg };
          }),
        }));
        doc.lineChart({ title: t("dailyAvg"), series, unit: u, fmt, xTicks: timeTicks(L) });
      }
    }
    // Then the readings themselves (the only chart for spans under 3 days).
    for (let i = 0; i < list.length; i += MAX_LINES_PER_CHART) {
      const part = list.slice(i, i + MAX_LINES_PER_CHART);
      doc.lineChart({ title: t("readingsOverTime"), series: part.map((s) => ({ name: name(s), points: ptsOf(s) })), unit: u, fmt, xTicks: timeTicks(L) });
    }
  }
  if ([...byType.keys()].some(isCounter)) doc.paragraph(t("counterNote"));

  if (input.params.includeReadings) {
    doc.heading(t("rawReadings"));
    const all: { t: number; label: string; id: string; v: number }[] = [];
    for (const s of chosen) for (const p of ptsOf(s)) all.push({ t: p.t, label: name(s), id: s.deviceIdentifier, v: p.v });
    all.sort((a, b) => a.t - b.t);
    const rows = all.slice(0, MAX_READINGS).map((r) => [fmtDateTime(L, r.t), r.label, r.id, fmtNum(L, r.v, 3)]);
    if (all.length > MAX_READINGS) doc.paragraph(t("truncatedReadings", { n: MAX_READINGS }));
    doc.table(
      [
        { title: t("time"), width: 1.4 },
        { title: t("sensor"), width: 2.6 },
        { title: t("devEui"), width: 1.5, fit: "shrink" },
        { title: t("value"), width: 1, align: "right" },
      ],
      rows,
      { size: 7.5 },
    );
  }
  return doc.finish();
}

// Spreadsheets: every reading (the CSV; no MAX_READINGS cap), then per-sensor statistics.
export async function dataSheets(input: RenderInput): Promise<Sheet[]> {
  const t = strings(input.locale);
  const { chosen, history, failed } = await loadData(input);
  // A spreadsheet has nowhere to say that some rows are missing: fail the export instead.
  if (failed.size) throw new Error(t("readFailed", { n: failed.size, error: [...failed.values()][0]! }));
  const readings: Sheet = {
    name: t("readings"),
    columns: [
      { title: `${t("time")} (${offsetLabel()})`, kind: "datetime" },
      { title: t("asset") },
      { title: t("model") },
      { title: t("devEui"), width: 22 },
      { title: t("sensor"), width: 36 },
      { title: t("type"), width: 20 },
      { title: t("value"), kind: "number" },
      { title: t("unit"), width: 8 },
      { title: t("sensorId"), width: 38 },
      { title: t("deviceUuid"), width: 38 },
    ],
    rows: [],
  };
  for (const s of chosen) {
    const u = metricFor(s.sensorType).unit;
    for (const p of history.get(s.sensorId) ?? []) readings.rows.push([p.t, s.assetName, s.deviceModel, s.deviceIdentifier, s.label, s.sensorType, p.v, u, s.sensorId, s.deviceId]);
  }
  readings.rows.sort((a, b) => (a[0] as number) - (b[0] as number));
  const summary: Sheet = {
    name: t("trends"),
    columns: [
      { title: t("sensor"), width: 36 },
      { title: t("devEui"), width: 22 },
      { title: t("type"), width: 20 },
      { title: t("unit"), width: 8 },
      { title: t("readings"), kind: "number" },
      { title: t("min"), kind: "number" },
      { title: t("avg"), kind: "number" },
      { title: t("max"), kind: "number" },
      { title: t("last"), kind: "number" },
      { title: t("lastAt"), kind: "datetime" },
    ],
    rows: chosen.map((s) => {
      const pts = history.get(s.sensorId) ?? [];
      const vs = pts.map((p) => p.v);
      const has = vs.length > 0;
      return [
        s.label,
        s.deviceIdentifier,
        s.sensorType,
        metricFor(s.sensorType).unit,
        vs.length,
        has ? Math.min(...vs) : null,
        has ? vs.reduce((a, b) => a + b, 0) / vs.length : null,
        has ? Math.max(...vs) : null,
        has ? vs.at(-1)! : null,
        pts.at(-1)?.t,
      ];
    }),
  };
  return [readings, summary];
}
