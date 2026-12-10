// Browser cache of CLOSED periods (days, months) for the Energy/Water Centers
// (@zc8/types centers.ts). A closed day never changes, so once fetched it is kept here and
// only missing days are requested again -- a revisit asks the API for nothing but the live part.
//
// Rotating and light by design:
//   - every write drops the periods older than what the dashboard shows (`keepFrom`, e.g. the first
//     day of last month): as months pass, old days leave on their own;
//   - one entry per (kind, org, team, filter, signature); a new signature (meters/sectors/liters per
//     pulse changed on the server) replaces the old entry instead of piling up;
//   - at most MAX_SETS entries (least recently used out), none older than MAX_AGE_DAYS;
//   - localStorage, small rows (~100-300 bytes per day): a full set is a few KB. If storage is
//     full or blocked (private mode), everything still works -- just without the cache.
const PREFIX = "zc8.days.v1|";
const MAX_SETS = 12;
const MAX_AGE_DAYS = 30;

type Entry<T> = { at: number; rows: Record<string, T> };

function keys(): string[] {
  try {
    return Object.keys(localStorage).filter((k) => k.startsWith(PREFIX));
  } catch {
    return [];
  }
}
function read<T>(key: string): Entry<T> | null {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as Entry<T>) : null;
  } catch {
    return null;
  }
}
function remove(key: string) {
  try {
    localStorage.removeItem(key);
  } catch {
    // storage unavailable
  }
}

// Drop entries of the same set under another signature, stale ones, and the least recently used
// beyond MAX_SETS.
function sweep(keep: string, base: string) {
  const now = Date.now();
  const entries = keys()
    .filter((k) => k !== keep)
    .map((k) => ({ k, at: read(k)?.at ?? 0 }));
  for (const e of entries) if (e.k.startsWith(base) || now - e.at > MAX_AGE_DAYS * 86_400_000) remove(e.k);
  const left = keys()
    .map((k) => ({ k, at: read(k)?.at ?? 0 }))
    .sort((a, b) => b.at - a.at);
  for (const e of left.slice(MAX_SETS)) remove(e.k);
}

function write<T>(key: string, base: string, rows: Record<string, T>) {
  const value = JSON.stringify({ at: Date.now(), rows } satisfies Entry<T>);
  try {
    localStorage.setItem(key, value);
  } catch {
    // Quota: clear our own cache and try once more (never touch other keys).
    for (const k of keys()) remove(k);
    try {
      localStorage.setItem(key, value);
    } catch {
      return;
    }
  }
  sweep(key, base);
}

// The rows for `periods` (period keys: "YYYY-MM-DD" or "YYYY-MM"), from the cache where present;
// the missing ones come from fetchRange(first missing, last missing) in ONE request. Rows the
// server returns under another signature are stored under that one.
export async function loadClosed<T extends Record<string, unknown>>(opts: {
  base: string; // kind|org|team|filter, without the signature
  sig: string;
  periods: string[];
  keyOf: (row: T) => string;
  keepFrom: string; // periods before this are dropped from the cache
  fetchRange: (from: string, to: string) => Promise<{ sig: string; rows: T[] }>;
}): Promise<T[]> {
  if (!opts.periods.length) return [];
  const key = `${PREFIX}${opts.base}|${opts.sig}`;
  const cached = read<T>(key)?.rows ?? {};
  const missing = opts.periods.filter((p) => !(p in cached));
  if (!missing.length) {
    // Touch the entry (LRU) without rewriting rows.
    write(key, `${PREFIX}${opts.base}|`, cached);
    return opts.periods.map((p) => cached[p]!);
  }
  let got = await opts.fetchRange(missing[0]!, missing.at(-1)!);
  // The server's signature moved on (meters changed meanwhile): the cached rows are stale, read all.
  if (got.sig !== opts.sig && missing.length < opts.periods.length) got = await opts.fetchRange(opts.periods[0]!, opts.periods.at(-1)!);
  const merged: Record<string, T> = got.sig === opts.sig ? { ...cached } : {};
  for (const r of got.rows) merged[opts.keyOf(r)] = r;
  const kept: Record<string, T> = {};
  for (const [p, r] of Object.entries(merged)) if (p >= opts.keepFrom) kept[p] = r;
  write(`${PREFIX}${opts.base}|${got.sig}`, `${PREFIX}${opts.base}|`, kept);
  return opts.periods.map((p) => merged[p]).filter((r): r is T => !!r);
}

// For "Clear cache" style actions and tests.
export function clearDayCache() {
  for (const k of keys()) remove(k);
}
