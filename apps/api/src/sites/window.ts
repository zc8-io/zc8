// A site's maintenance window (D84): approved updates are released to the site only inside it.
import type { SiteWindow } from "../db/sites/schema";

// Is `at` inside the window? Weekday and HH:MM in the window's time zone; a window may cross midnight
// (it belongs to the day it starts on).
export function inWindow(w: SiteWindow, at = new Date()): boolean {
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat("en-US", { timeZone: w.tz || "UTC", weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(at);
  } catch {
    return false;
  }
  const wd = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(parts.find((p) => p.type === "weekday")?.value ?? "");
  const minutes = Number(parts.find((p) => p.type === "hour")?.value) * 60 + Number(parts.find((p) => p.type === "minute")?.value);
  const [h, m] = (w.start ?? "02:00").split(":").map(Number);
  const start = (h ?? 0) * 60 + (m ?? 0);
  const len = Math.max(0, Math.min(24, w.hours ?? 0)) * 60;
  // started today, or started yesterday and runs past midnight
  if (w.days.includes(wd) && minutes >= start && minutes < start + len) return true;
  const yesterday = (wd + 6) % 7;
  return w.days.includes(yesterday) && start + len > 1440 && minutes < start + len - 1440;
}

