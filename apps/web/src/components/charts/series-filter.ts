import { useContext, useMemo, useState } from "react";
import { Ctx } from "./group-context";
import type { Trace } from "./SignalChart";

// Series chips (SignalChart.tsx): which traces a chart shows -- its own picks, else its
// ChartGroup's page-wide filter, else all.
export const keyOf = (tr: Trace) => tr.key ?? tr.label;

// Which series a chart shows: its own picks, else the group's filter, else all.
export function useShownTraces(traces: Trace[]) {
  const group = useContext(Ctx);
  const [picked, setPicked] = useState<string[]>([]);
  const keys = useMemo(() => [...new Set(traces.map(keyOf))], [traces]);
  const own = picked.filter((k) => keys.includes(k));
  const global = group?.filter ?? [];
  const selection = own.length ? own : global;
  const selKey = selection.join("|");
  const shown = useMemo(() => {
    const sel = selKey ? selKey.split("|") : [];
    return sel.length ? traces.filter((tr) => sel.includes(keyOf(tr))) : traces;
  }, [traces, selKey]);
  const toggle = (k: string) => setPicked((p) => {
    // The first click while the group filter applies starts from what is on screen.
    const base = p.filter((x) => keys.includes(x)).length ? p : global.filter((x) => keys.includes(x));
    return base.includes(k) ? base.filter((x) => x !== k) : [...base, k];
  });
  return { shown, keys, selection, toggle, reset: () => setPicked([]) };
}

