import { useMemo, useState } from "react";

// Click a column title to sort by it: ascending, then descending, then back to the original order.
// Empty values always go last. Strings compare naturally ("node 2" before "node 10").
export type SortValue = string | number | boolean | null | undefined;
export type SortState = { key: string; dir: 1 | -1 } | null;

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

export function useSort<T>(rows: T[], getters: Record<string, (row: T) => SortValue>, initial: SortState = null) {
  const [sort, setSort] = useState<SortState>(initial);
  const sorted = useMemo(() => {
    const get = sort ? getters[sort.key] : undefined;
    if (!sort || !get) return rows;
    const empty = (v: SortValue) => v === null || v === undefined || v === "";
    return rows
      .map((r, i) => ({ r, i, v: get(r) }))
      .sort((a, b) => {
        if (empty(a.v) || empty(b.v)) return empty(a.v) === empty(b.v) ? a.i - b.i : empty(a.v) ? 1 : -1;
        const c = typeof a.v === "string" || typeof b.v === "string" ? collator.compare(String(a.v), String(b.v)) : Number(a.v) - Number(b.v);
        return c * sort.dir || a.i - b.i;
      })
      .map((x) => x.r);
    // getters is a fresh object each render; what it reads is in rows.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, sort]);
  const toggle = (key: string) => setSort((s) => (!s || s.key !== key ? { key, dir: 1 } : s.dir === 1 ? { key, dir: -1 } : null));
  return { sorted, sort, toggle };
}
