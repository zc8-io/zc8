import { useMemo, useState } from "react";
import { Filter, X } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { t } from "@/i18n";

// Pick assets to narrow a dashboard (or one widget) to: the API then only counts the meters/tanks
// at or under those assets. Shared by the Energy and Water dashboards.
export function AssetFilter({
  options,
  value,
  onChange,
  compact = false,
}: {
  options: { id: string; name: string; count?: number }[];
  value: string[];
  onChange: (ids: string[]) => void;
  compact?: boolean;
}) {
  const [q, setQ] = useState("");
  const shown = useMemo(() => {
    const n = q.trim().toLowerCase();
    return n ? options.filter((o) => o.name.toLowerCase().includes(n)) : options;
  }, [options, q]);
  const picked = new Set(value);
  const names = options.filter((o) => picked.has(o.id)).map((o) => o.name);
  const label = !value.length ? t("dash.allAssets") : names.length === 1 ? names[0]! : t("dash.nAssets", { n: value.length });

  return (
    <Popover>
      <PopoverTrigger
        render={
          <button
            type="button"
            className={`flex max-w-full items-center gap-1.5 rounded-md border bg-background ${compact ? "px-2 py-0.5 text-xs" : "px-2.5 py-1.5 text-sm"} ${value.length ? "border-primary/60 text-foreground" : "text-muted-foreground"} hover:bg-muted`}
            title={t("dash.filterAssets")}
          />
        }
      >
        <Filter className={compact ? "size-3" : "size-4"} />
        <span className="truncate">{label}</span>
        {value.length > 0 && (
          <span
            role="button"
            tabIndex={0}
            aria-label={t("reports.clear")}
            className="rounded p-0.5 hover:bg-muted-foreground/20"
            onClick={(e) => {
              e.stopPropagation();
              onChange([]);
            }}
            onKeyDown={(e) => e.key === "Enter" && onChange([])}
          >
            <X className="size-3" />
          </span>
        )}
      </PopoverTrigger>
      <PopoverContent align="start" className="w-72 p-0">
        <div className="border-b p-2">
          <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder={t("common.search")} className="w-full rounded border bg-background px-2 py-1 text-sm" />
        </div>
        <ul className="max-h-72 overflow-y-auto p-1">
          {shown.map((o) => (
            <li key={o.id}>
              <label className="flex cursor-pointer items-center gap-2 rounded px-2 py-1 text-sm hover:bg-muted">
                <input
                  type="checkbox"
                  checked={picked.has(o.id)}
                  onChange={(e) => onChange(e.target.checked ? [...value, o.id] : value.filter((x) => x !== o.id))}
                />
                <span className="min-w-0 flex-1 truncate">{o.name}</span>
                {o.count !== undefined && <span className="text-xs text-muted-foreground">{o.count}</span>}
              </label>
            </li>
          ))}
          {shown.length === 0 && <li className="px-2 py-3 text-center text-sm text-muted-foreground">{t("reports.nothing")}</li>}
        </ul>
        <div className="flex justify-between border-t p-2 text-xs">
          <button type="button" className="text-muted-foreground hover:underline" onClick={() => onChange([])}>
            {t("dash.allAssets")}
          </button>
          <span className="text-muted-foreground">{t("dash.nSelected", { n: value.length })}</span>
        </div>
      </PopoverContent>
    </Popover>
  );
}
