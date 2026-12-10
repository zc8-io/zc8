import { useSyncExternalStore } from "react";

// The Tailwind breakpoint the window is at right now (same widths as the CSS: lg 1024, xl 1280,
// 2xl 1536), for sizes that live in JS -- chart heights, canvas sizes -- and must follow the CSS.
export type Breakpoint = "base" | "sm" | "md" | "lg" | "xl" | "2xl";
const WIDTHS: [Breakpoint, number][] = [["2xl", 1536], ["xl", 1280], ["lg", 1024], ["md", 768], ["sm", 640]];

const current = (): Breakpoint => {
  if (typeof window === "undefined") return "lg";
  const w = window.innerWidth;
  return WIDTHS.find(([, px]) => w >= px)?.[0] ?? "base";
};
const subscribe = (cb: () => void) => {
  window.addEventListener("resize", cb);
  return () => window.removeEventListener("resize", cb);
};
export const useBreakpoint = () => useSyncExternalStore(subscribe, current, () => "lg" as Breakpoint);

// Pick a value by breakpoint: the entry for the current one, else the nearest smaller one.
const ORDER: Breakpoint[] = ["base", "sm", "md", "lg", "xl", "2xl"];
export function byBreakpoint<T>(bp: Breakpoint, values: Partial<Record<Breakpoint, T>> & { base: T }): T {
  for (let i = ORDER.indexOf(bp); i >= 0; i--) {
    const v = values[ORDER[i]!];
    if (v !== undefined) return v;
  }
  return values.base;
}
