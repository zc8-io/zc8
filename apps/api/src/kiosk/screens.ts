// Screens of a player (DECISIONS.md D49; table dashboards.screens). A player is the paired PC/Pi
// (a `displays` row); each of its monitors is a screen with its own UUIDv7, wall position, shape
// and content. Shared by the player endpoints (routes/displays.ts), the agent's desired state
// (displays/agent.ts) and the admin console (routes/admin-displays.ts).
import { asc, eq, inArray } from "drizzle-orm";
import { db } from "../db/client";
import { dashboards, playlistItems, screens, WALL_SIZE, MAX_SCREENS, type KioskPage, type Monitor, type Screen } from "../db/kiosk/schema";

// A dashboard (spec) or an app page (D76: "safety/work", ...) the player renders itself.
export type ScreenItem = { id: string | null; title: string; spec: unknown; page: KioskPage | null; durationSec: number };

const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a);

// A monitor's shape as stored: aspect of its long side to its short side, plus orientation.
export function shapeOf(width: number, height: number) {
  const long = Math.max(width, height);
  const short = Math.min(width, height);
  const g = gcd(long, short) || 1;
  let w = long / g;
  let h = short / g;
  // 1366x768 -> 683:384 -- show the standard name it's meant to be.
  if (Math.abs(long / short - 16 / 9) < 0.02) [w, h] = [16, 9];
  else if (Math.abs(long / short - 16 / 10) < 0.02) [w, h] = [16, 10];
  return { aspectW: w, aspectH: h, orientation: height > width ? ("portrait" as const) : ("landscape" as const) };
}

// Monitors as the OS lays them out -> wall cells: rows by vertical position, columns left to right
// within a row (a monitor's top within half a height of the row's first counts as the same row).
// At most WALL_SIZE x WALL_SIZE.
export function layoutFromMonitors(monitors: Monitor[]) {
  const sorted = [...monitors].filter((m) => m.width > 0 && m.height > 0).sort((a, b) => a.y - b.y || a.x - b.x).slice(0, MAX_SCREENS);
  const rows: Monitor[][] = [];
  for (const m of sorted) {
    const row = rows.find((r) => Math.abs(r[0]!.y - m.y) < r[0]!.height / 2);
    if (row) row.push(m);
    else rows.push([m]);
  }
  const out: { monitor: number; col: number; row: number; name: string; aspectW: number; aspectH: number; orientation: "landscape" | "portrait" }[] = [];
  rows.slice(0, WALL_SIZE).forEach((r, ri) =>
    r
      .sort((a, b) => a.x - b.x)
      .slice(0, WALL_SIZE)
      .forEach((m, ci) => out.push({ monitor: sorted.indexOf(m), col: ci, row: ri, name: m.name || `Screen ${out.length + 1}`, ...shapeOf(m.width, m.height) })),
  );
  return out;
}

export async function playerScreens(playerId: string): Promise<Screen[]> {
  return db.select().from(screens).where(eq(screens.playerId, playerId)).orderBy(asc(screens.row), asc(screens.col));
}

// What a screen shows: one dashboard or app page (no rotation), or a playlist's items in order.
export async function screenItems(s: Pick<Screen, "dashboardId" | "playlistId" | "page">): Promise<ScreenItem[]> {
  if (s.page) return [{ id: null, title: s.page, spec: null, page: s.page, durationSec: 0 }];
  if (s.dashboardId) {
    const [d] = await db.select({ id: dashboards.id, title: dashboards.title, spec: dashboards.spec }).from(dashboards).where(eq(dashboards.id, s.dashboardId));
    return d ? [{ ...d, page: null, durationSec: 0 }] : [];
  }
  if (!s.playlistId) return [];
  const rows = await db
    .select({ id: dashboards.id, title: dashboards.title, spec: dashboards.spec, page: playlistItems.page, durationSec: playlistItems.durationSec })
    .from(playlistItems)
    .leftJoin(dashboards, eq(dashboards.id, playlistItems.dashboardId))
    .where(eq(playlistItems.playlistId, s.playlistId))
    .orderBy(asc(playlistItems.position));
  return rows.flatMap((r): ScreenItem[] => (r.page ? [{ id: null, title: r.page, spec: null, page: r.page, durationSec: r.durationSec }] : r.id ? [{ id: r.id, title: r.title!, spec: r.spec, page: null, durationSec: r.durationSec }] : []));
}

// Every app page any screen of the player shows (D76): what its app-page endpoints may serve.
export async function playerPages(playerId: string): Promise<Set<KioskPage>> {
  const out = new Set<KioskPage>();
  for (const s of await playerScreens(playerId)) for (const it of await screenItems(s)) if (it.page) out.add(it.page);
  return out;
}

// Every dashboard any screen of the player shows: what its data endpoints may serve.
export async function playerSpecs(playerId: string): Promise<unknown[]> {
  const list = await playerScreens(playerId);
  const direct = list.map((s) => s.dashboardId).filter((x): x is string => !!x);
  const pls = list.map((s) => s.playlistId).filter((x): x is string => !!x);
  const [a, b] = await Promise.all([
    direct.length ? db.select({ spec: dashboards.spec }).from(dashboards).where(inArray(dashboards.id, direct)) : Promise.resolve([]),
    pls.length
      ? db.select({ spec: dashboards.spec }).from(playlistItems).innerJoin(dashboards, eq(dashboards.id, playlistItems.dashboardId)).where(inArray(playlistItems.playlistId, pls))
      : Promise.resolve([]),
  ]);
  return [...a, ...b].map((r) => r.spec);
}

// The wall cell for a new screen: the first free one, row by row.
export function freeCell(taken: { col: number; row: number }[]): { col: number; row: number } | null {
  for (let row = 0; row < WALL_SIZE; row++) for (let col = 0; col < WALL_SIZE; col++) if (!taken.some((t) => t.col === col && t.row === row)) return { col, row };
  return null;
}
