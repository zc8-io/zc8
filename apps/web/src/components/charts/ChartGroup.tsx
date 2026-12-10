import { useCallback, useEffect, useMemo, useState, type ComponentProps, type ReactNode } from "react";
import { Maximize2, MousePointer2, ZoomIn, ZoomOut } from "lucide-react";
import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import { SignalChart } from "./SignalChart";
import { Ctx, useChartGroup } from "./group-context";
import { clampView, type View } from "./view";

// One x window + one cursor for every chart inside (DECISIONS.md D47): zoom or pan any of them and
// all follow, hover one and all show the same instant -- i2/Catapult style. Until the user zooms,
// the window follows `full` (live charts keep scrolling); after, it holds still until "show
// everything" (double-click, Esc/0, or the toolbar). `settled` is the window ~300 ms after the last
// gesture: what a chart re-fetches finer data for (dynamic detail).
export function ChartGroup({ full, minSpan, children }: { full: View; minSpan?: number; children: ReactNode }) {
  const [held, setHeld] = useState<View | null>(null);
  const [cursor, setCursor] = useState<number | null>(null);
  const view = useMemo(() => (held ? clampView(held, full, minSpan) : full), [held, full, minSpan]);
  const [settled, setSettled] = useState<View>(view);
  useEffect(() => {
    const id = setTimeout(() => setSettled(view), 300);
    return () => clearTimeout(id);
  }, [view]);
  const setView = useCallback((v: View) => setHeld(v[0] <= full[0] && v[1] >= full[1] ? null : v), [full]);
  const reset = useCallback(() => setHeld(null), []);
  const [filter, setFilter] = useState<string[]>([]);
  const toggleFilter = useCallback((k: string) => setFilter((f) => (f.includes(k) ? f.filter((x) => x !== k) : [...f, k])), []);
  const clearFilter = useCallback(() => setFilter([]), []);
  const value = useMemo(
    () => ({ full, view, settled, zoomed: !!held, setView, reset, cursor, setCursor, minSpan, filter, toggleFilter, clearFilter }),
    [full, view, settled, held, setView, reset, cursor, minSpan, filter, toggleFilter, clearFilter],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}


// A SignalChart wired to the surrounding ChartGroup.
export function GroupChart(props: Omit<ComponentProps<typeof SignalChart>, "view" | "full" | "onView" | "cursor" | "onCursor">) {
  const g = useChartGroup();
  return <SignalChart minSpan={g.minSpan} {...props} view={g.view} full={g.full} onView={g.setView} cursor={g.cursor} onCursor={g.setCursor} />;
}

// Zoom buttons (touch screens and discoverability), "show everything", and the gesture help.
export function ChartToolbar({ className, children }: { className?: string; children?: ReactNode }) {
  const g = useChartGroup();
  const zoom = (f: number) => {
    const c = (g.view[0] + g.view[1]) / 2;
    const h = ((g.view[1] - g.view[0]) * f) / 2;
    g.setView(clampView([c - h, c + h], g.full, g.minSpan));
  };
  const btn = "inline-flex size-7 items-center justify-center rounded-md border bg-background text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-40";
  return (
    <div className={cn("flex items-center gap-1 text-xs text-muted-foreground", className)}>
      {children}
      <button type="button" className={btn} onClick={() => zoom(0.5)} title={t("chart.zoomIn")} aria-label={t("chart.zoomIn")}>
        <ZoomIn className="size-3.5" />
      </button>
      <button type="button" className={btn} onClick={() => zoom(2)} disabled={!g.zoomed} title={t("chart.zoomOut")} aria-label={t("chart.zoomOut")}>
        <ZoomOut className="size-3.5" />
      </button>
      <button type="button" className={btn} onClick={g.reset} disabled={!g.zoomed} title={t("chart.reset")} aria-label={t("chart.reset")}>
        <Maximize2 className="size-3.5" />
      </button>
      <span className={btn} title={t("chart.hint")} aria-label={t("chart.hint")} role="img">
        <MousePointer2 className="size-3.5" />
      </span>
    </div>
  );
}

