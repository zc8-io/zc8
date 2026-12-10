// Panel (TV screens) assembly — aggregates incidents + KPIs into one payload the frontend
// renders directly. English names throughout (see db.ts); response fields are snake_case
// following this repo's existing JSON convention (see src/db/schema.ts), English words.
import { listIncidentDates, listIncidentsForYear, listPublicCategories, listWorkKpisForYear, type CommitteeRef, type System, type WorkKpi } from "./db";

const DEFAULT_MAN_HOURS = 109340; // used for a month with no KPI entry yet
const START_DATE = process.env.CRUZ_INICIO ?? "2026-01-01"; // start of the streak count

const pad = (n: number) => String(n).padStart(2, "0");
// Frequency/severity rate: cases per million man-hours (target 0).
const rate = (n: number, manHours: number) => (manHours ? +((n * 1_000_000) / manHours).toFixed(2) : 0);

export type Streak = {
  current: number; // consecutive days without an incident, ending today
  record: number; // longest streak since START_DATE
  last: string | null; // date of the last incident (YYYY-MM-DD)
  start: string;
};

// Walks day by day from START_DATE to today: resets the streak on a day that had an incident,
// otherwise increments it and updates the record. (Same rule as the old app.)
async function calculateStreak(c: CommitteeRef, system: System): Promise<Streak> {
  const dates = await listIncidentDates(c, system);
  const marked = new Set(dates.map((d) => `${d.year}-${pad(d.month)}-${pad(d.day)}`));

  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const d = new Date(`${START_DATE}T00:00:00`);
  let current = 0;
  let record = 0;
  let last: string | null = null;

  while (d <= today) {
    const key = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    if (marked.has(key)) {
      current = 0;
      last = key;
    } else {
      current++;
      if (current > record) record = current;
    }
    d.setDate(d.getDate() + 1);
  }
  return { current, record, last, start: START_DATE };
}

export async function buildPanel(c: CommitteeRef, system: System, year: number, month: number) {
  const [incidentsYear, streak] = await Promise.all([listIncidentsForYear(c, system, year), calculateStreak(c, system)]);
  const incidentsMonth = incidentsYear.filter((i) => i.month === month);
  const base = { year, month, incidents_month: incidentsMonth, streak };

  if (system === "work") {
    // 12 months of rates (frequency with/without lost time + severity).
    const kpis = await listWorkKpisForYear(c, year);
    const kpiForMonth = (m: number): WorkKpi => kpis.find((k) => k.month === m) ?? { manHours: 0, lostDays: 0 };

    const kpiYear = Array.from({ length: 12 }, (_, i) => {
      const m = i + 1;
      const monthIncidents = incidentsYear.filter((o) => o.month === m);
      const withLeave = monthIncidents.filter((o) => o.severity === "red").length;
      const withoutLeave = monthIncidents.filter((o) => o.severity === "yellow").length;
      const k = kpiForMonth(m);
      const manHours = k.manHours || DEFAULT_MAN_HOURS;
      return {
        month: m,
        accidents_with_leave: withLeave,
        accidents_without_leave: withoutLeave,
        freq_rate_with_leave: rate(withLeave, manHours),
        freq_rate_without_leave: rate(withoutLeave, manHours),
        severity_rate: rate(k.lostDays, manHours),
      };
    });

    const k = kpiForMonth(month);
    const manHours = k.manHours || DEFAULT_MAN_HOURS;
    const { accidents_with_leave, accidents_without_leave } = kpiYear[month - 1];
    const kpiMonth = {
      man_hours: k.manHours,
      lost_days: k.lostDays,
      accidents_with_leave,
      accidents_without_leave,
      total: accidents_with_leave + accidents_without_leave,
      freq_rate: rate(accidents_with_leave + accidents_without_leave, manHours),
      freq_rate_with_leave: rate(accidents_with_leave, manHours),
      freq_rate_without_leave: rate(accidents_without_leave, manHours),
      severity_rate: rate(k.lostDays, manHours),
    };
    return { ...base, kpi_month: kpiMonth, kpi_year: kpiYear };
  }

  // Floating population: category list (name/color from the DB) + counts per category (12
  // months for the year + the month) and the month's accident x incident summary.
  const categories = await listPublicCategories(c);
  const categoriesYear: Record<string, number[]> = {};
  for (const i of incidentsYear) {
    const cat = i.category ?? "outros";
    (categoriesYear[cat] ??= Array(12).fill(0))[i.month - 1]++;
  }
  const categoriesMonth: Record<string, number> = {};
  const typeSummary = { accident: 0, incident: 0 };
  for (const i of incidentsMonth) {
    const cat = i.category ?? "outros";
    categoriesMonth[cat] = (categoriesMonth[cat] ?? 0) + 1;
    if (i.type === "accident") typeSummary.accident++;
    else typeSummary.incident++;
  }
  return { ...base, categories, categories_year: categoriesYear, categories_month: categoriesMonth, type_summary: typeSummary };
}
