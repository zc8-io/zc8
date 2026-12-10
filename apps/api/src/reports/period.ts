// Report periods in the organization's wall-clock time. REPORTS_UTC_OFFSET_MINUTES (default -180,
// Brazil, which has had no DST since 2019) decides where a "month" or "day" starts.
import type { ReportPeriod } from "../db/reports/schema";

const OFFSET_MIN = Number(process.env.REPORTS_UTC_OFFSET_MINUTES ?? -180);
const DAY = 86_400_000;

export const localMidnightUtc = (y: number, m0: number, d: number) => new Date(Date.UTC(y, m0, d) - OFFSET_MIN * 60_000);
export function localParts(t: number | Date) {
  const l = new Date((typeof t === "number" ? t : t.getTime()) + OFFSET_MIN * 60_000);
  return { y: l.getUTCFullYear(), m: l.getUTCMonth(), d: l.getUTCDate(), hh: l.getUTCHours(), mm: l.getUTCMinutes() };
}
// Epoch ms shifted to the org's wall clock (for spreadsheets, which have no time zones).
export const toLocalMs = (t: number) => t + OFFSET_MIN * 60_000;
// "+HH:MM"/"-HH:MM" label of the reporting offset.
export const offsetLabel = () => `UTC${OFFSET_MIN < 0 ? "-" : "+"}${String(Math.floor(Math.abs(OFFSET_MIN) / 60)).padStart(2, "0")}:${String(Math.abs(OFFSET_MIN) % 60).padStart(2, "0")}`;
// "YYYY-MM-DD" of the local day a timestamp falls in.
export function localDayKey(t: number) {
  const p = localParts(t);
  return `${p.y}-${String(p.m + 1).padStart(2, "0")}-${String(p.d).padStart(2, "0")}`;
}

export type ResolvedPeriod = { start: Date; end: Date };

export function resolvePeriod(period: ReportPeriod, startDate?: string | null, endDate?: string | null, now = new Date()): ResolvedPeriod {
  const { y, m } = localParts(now);
  switch (period) {
    case "last_7_days":
      return { start: new Date(now.getTime() - 7 * DAY), end: now };
    case "last_30_days":
      return { start: new Date(now.getTime() - 30 * DAY), end: now };
    case "this_month":
      return { start: localMidnightUtc(y, m, 1), end: now };
    case "last_month":
      return { start: localMidnightUtc(y, m - 1, 1), end: localMidnightUtc(y, m, 1) };
    case "custom": {
      // Dates (YYYY-MM-DD, local, end inclusive) or exact ISO date-times with a timezone (the query
      // builder's ranges).
      const parse = (v: string | null | undefined, isEnd: boolean) => {
        const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v ?? "");
        if (day) return new Date(localMidnightUtc(Number(day[1]), Number(day[2]) - 1, Number(day[3])).getTime() + (isEnd ? DAY : 0));
        const at = /^\d{4}-\d{2}-\d{2}T.*(Z|[+-]\d{2}:\d{2})$/.test(v ?? "") ? new Date(v!) : null;
        if (!at || Number.isNaN(at.getTime())) throw new Error("custom period needs start and end dates (YYYY-MM-DD or ISO date-times)");
        return at;
      };
      const start = parse(startDate, false);
      const end = parse(endDate, true);
      if (end <= start) throw new Error("the end date must not be before the start date");
      if (end.getTime() - start.getTime() > 366 * DAY) throw new Error("a report covers at most 366 days");
      return { start, end: end > now ? now : end };
    }
  }
}

// Every local day from start to end, as day keys (chart x axis).
export function daysBetween(start: Date, end: Date): string[] {
  const out: string[] = [];
  for (let t = start.getTime(); t < end.getTime(); t += DAY) {
    const k = localDayKey(t);
    if (out.at(-1) !== k) out.push(k);
  }
  const last = localDayKey(end.getTime() - 1);
  if (out.at(-1) !== last) out.push(last);
  return out;
}
