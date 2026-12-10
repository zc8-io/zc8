import type { LucideIcon } from "lucide-react";
import { Armchair, Bug, CircleHelp, DoorClosed, Droplet, Hammer, Lightbulb, ShieldAlert, Sparkles, ThermometerSnowflake, Trees, Wrench, Zap } from "lucide-react";
import type { Category, Priority, RequestStatus, WorkOrderStatus } from "@/lib/facilities";

// Shared, non-component bits of the Facilities UI (kept apart for React fast refresh).
export const CATEGORY_ICON: Record<Category, LucideIcon> = {
  leak: Droplet,
  plumbing: Wrench,
  lighting: Lightbulb,
  electrical: Zap,
  hvac: ThermometerSnowflake,
  doors_locks: DoorClosed,
  furniture: Armchair,
  broken: Hammer,
  cleaning: Sparkles,
  pest: Bug,
  grounds: Trees,
  safety: ShieldAlert,
  other: CircleHelp,
};

export const STATUS_TONE: Record<RequestStatus, string> = {
  new: "bg-red-500/15 text-red-700 dark:text-red-300",
  assigned: "bg-red-500/10 text-red-700 dark:text-red-300",
  in_progress: "bg-yellow-500/20 text-yellow-800 dark:text-yellow-300",
  on_hold: "bg-orange-500/15 text-orange-800 dark:text-orange-300",
  resolved: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
  closed: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  cancelled: "bg-muted text-muted-foreground",
};

export const WO_TONE: Record<WorkOrderStatus, string> = {
  open: "bg-red-500/15 text-red-700 dark:text-red-300",
  assigned: "bg-sky-500/15 text-sky-700 dark:text-sky-300",
  in_progress: "bg-yellow-500/20 text-yellow-800 dark:text-yellow-300",
  on_hold: "bg-orange-500/15 text-orange-800 dark:text-orange-300",
  done: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
  cancelled: "bg-muted text-muted-foreground",
};

export const PRIORITY_TONE: Record<Priority, string> = {
  low: "text-muted-foreground",
  medium: "text-sky-700 dark:text-sky-300",
  high: "text-orange-700 dark:text-orange-300",
  urgent: "font-semibold text-red-700 dark:text-red-300",
};

export const field = "grid gap-1 text-sm";
// Without a width: for selects/inputs that size themselves (w-auto, w-24, ...).
export const inputBase = "h-9 min-w-0 rounded-lg border bg-background px-2.5 text-sm outline-none focus-visible:ring-3 focus-visible:ring-ring/40";
export const input = `${inputBase} w-full`;
export const area = "min-h-20 w-full min-w-0 rounded-lg border bg-background px-2.5 py-2 text-sm outline-none focus-visible:ring-3 focus-visible:ring-ring/40";
export const label = "text-xs text-muted-foreground";

// "3 h", "2 d 4 h"
export function fmtHours(h: number): string {
  if (h < 1) return `${Math.max(1, Math.round(h * 60))} min`;
  if (h < 48) return `${Math.round(h)} h`;
  const d = Math.floor(h / 24);
  const r = Math.round(h - d * 24);
  return r ? `${d} d ${r} h` : `${d} d`;
}

// "datetime-local" input value <-> ISO
export const toLocalInput = (iso: string | null) => {
  if (!iso) return "";
  const d = new Date(iso);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
};
export const fromLocalInput = (v: string) => (v ? new Date(v).toISOString() : null);
