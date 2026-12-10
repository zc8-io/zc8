import { createContext, useContext } from "react";
import type { View } from "./view";

// The shared window/cursor of a ChartGroup (ChartGroup.tsx).
export type Group = {
  full: View;
  view: View;
  settled: View;
  zoomed: boolean;
  setView: (v: View) => void;
  reset: () => void;
  cursor: number | null;
  setCursor: (x: number | null) => void;
  minSpan?: number;
  // Series filter for every chart of the group (a page's "show only current_i_avg" chips): trace
  // keys (Trace.key ?? label); empty = no filter. A chart's own chip clicks override it.
  filter: string[];
  toggleFilter: (key: string) => void;
  clearFilter: () => void;
};
export const Ctx = createContext<Group | null>(null);

export function useChartGroup(): Group {
  const g = useContext(Ctx);
  if (!g) throw new Error("useChartGroup outside <ChartGroup>");
  return g;
}
