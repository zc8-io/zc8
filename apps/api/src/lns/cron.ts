// 5-field cron (minute hour day-of-month month day-of-week), evaluated in the org's local time
// (REPORTS_UTC_OFFSET_MINUTES, default -180). Supports *, lists (1,5), ranges (1-5), steps (*/15,
// 8-18/2); day-of-week 0-7 with 0 and 7 = Sunday. Classic semantics: when both day fields are
// restricted, either matching is enough.
const RANGES: [number, number][] = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];

export type Cron = { sets: Set<number>[]; domStar: boolean; dowStar: boolean };

export function parseCron(expr: string): Cron {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error("cron needs 5 fields: minute hour day month weekday");
  const sets = parts.map((field, i) => {
    const [lo, hi] = RANGES[i]!;
    const set = new Set<number>();
    for (const item of field.split(",")) {
      const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(item);
      if (!m) throw new Error(`bad cron field "${field}"`);
      const step = m[4] ? Number(m[4]) : 1;
      const from = m[1] === "*" ? lo : Number(m[2]);
      const to = m[1] === "*" ? hi : m[3] !== undefined ? Number(m[3]) : m[4] ? hi : from;
      if (from < lo || to > hi || from > to || step < 1) throw new Error(`cron value out of range in "${field}"`);
      for (let v = from; v <= to; v += step) set.add(i === 4 && v === 7 ? 0 : v);
    }
    return set;
  });
  return { sets, domStar: parts[2] === "*", dowStar: parts[4] === "*" };
}

const offsetMinutes = () => Number(process.env.REPORTS_UTC_OFFSET_MINUTES ?? -180);

export function cronMatches(c: Cron, at: Date, offset = offsetMinutes()): boolean {
  const l = new Date(at.getTime() + offset * 60_000);
  const [min, hour, dom, mon, dow] = c.sets as [Set<number>, Set<number>, Set<number>, Set<number>, Set<number>];
  if (!min.has(l.getUTCMinutes()) || !hour.has(l.getUTCHours()) || !mon.has(l.getUTCMonth() + 1)) return false;
  const d = dom.has(l.getUTCDate());
  const w = dow.has(l.getUTCDay());
  if (c.domStar && c.dowStar) return true;
  if (c.domStar) return w;
  if (c.dowStar) return d;
  return d || w;
}

// Next matching minute after `from` (UI preview); null when nothing matches within a year.
export function nextRun(c: Cron, from: Date, offset = offsetMinutes()): Date | null {
  const t = new Date(Math.floor(from.getTime() / 60_000) * 60_000 + 60_000);
  for (let i = 0; i < 366 * 24 * 60; i++, t.setTime(t.getTime() + 60_000)) if (cronMatches(c, t, offset)) return new Date(t);
  return null;
}
