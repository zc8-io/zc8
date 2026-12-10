import { ArrowDown, ArrowUp, ArrowUpDown } from "lucide-react";
import { fmtDateTime, fmtNumber, t } from "@/i18n";
import { cn } from "@/lib/utils";
import type { ActivitySource } from "./activity";
import type { SortState } from "./use-sort";

// A sortable column title (features/registry/use-sort.ts).
export function SortTh({ k, sort, onSort, children, className }: { k: string; sort: SortState; onSort: (k: string) => void; children: React.ReactNode; className?: string }) {
  const on = sort?.key === k;
  const Icon = !on ? ArrowUpDown : sort.dir === 1 ? ArrowUp : ArrowDown;
  return (
    <th className={cn("p-2", className)} aria-sort={!on ? "none" : sort.dir === 1 ? "ascending" : "descending"}>
      <button type="button" onClick={() => onSort(k)} className={cn("inline-flex items-center gap-1 uppercase hover:text-foreground", on && "text-foreground")} title={t("registry.sortBy")}>
        {children}
        <Icon className={cn("size-3", !on && "opacity-40")} />
      </button>
    </th>
  );
}

const ago = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return t("sre.ago.s", { n: s });
  if (s < 3600) return t("sre.ago.m", { n: Math.round(s / 60) });
  if (s < 86_400) return t("sre.ago.h", { n: Math.round(s / 3600) });
  return t("sre.ago.d", { n: Math.round(s / 86_400) });
};

// Last activity: date and time, how long ago, colored by freshness (green < 1 h, amber < 24 h).
export function SeenCell({ seen, now }: { seen: { t: number; source: ActivitySource } | undefined; now: number }) {
  if (!seen) return <td className="p-2 text-xs text-muted-foreground">{t("registry.neverSeen")}</td>;
  const age = now - seen.t;
  const tone = age < 3_600_000 ? "bg-emerald-500" : age < 86_400_000 ? "bg-amber-500" : "bg-muted-foreground/40";
  return (
    <td className="whitespace-nowrap p-2 text-xs" title={t(`registry.seenSource.${seen.source}`)}>
      <span className={cn("mr-1.5 inline-block size-2 rounded-full align-middle", tone)} />
      {fmtDateTime(seen.t)}
      <span className="block pl-3.5 text-muted-foreground">{ago(age)}</span>
    </td>
  );
}

// A sensor's newest value with its time.
export function ValueCell({ last, now }: { last: { v: number; t: number } | undefined; now: number }) {
  if (!last) return <td className="p-2 text-xs text-muted-foreground">—</td>;
  const digits = Math.abs(last.v) >= 100 ? 1 : Math.abs(last.v) >= 1 ? 2 : 3;
  return (
    <td className="whitespace-nowrap p-2 text-xs" title={fmtDateTime(last.t)}>
      <span className="font-mono text-sm tabular-nums">{fmtNumber(last.v, { maximumFractionDigits: digits })}</span>
      <span className="block text-muted-foreground">{ago(now - last.t)}</span>
    </td>
  );
}
