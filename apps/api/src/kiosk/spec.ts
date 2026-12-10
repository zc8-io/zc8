// Dashboard spec v1 (dashboards.dashboards.spec; DECISIONS.md D11): what a dashboard shows,
// rendered by apps/web's generic engine -- a dashboard is data, never a deploy. A display shows
// one dashboard at a time, full-screen, rotating through its playlist.
import { t, type Static } from "elysia";
import { oneOf } from "../lib/one-of";

export const widgetSchema = t.Union([
  // (The lobby safety panels were a widget here until D76: they are the Safety app's own pages, which a
  // kiosk shows as playlist items / screen content -- committees/0002 moved stored specs.)
  // Live line chart of up to 12 of the org's sensors over the last `minutes`.
  t.Object({
    type: t.Literal("series"),
    title: t.String({ minLength: 1, maxLength: 120 }),
    sensorIds: t.Array(t.String({ format: "uuid" }), { minItems: 1, maxItems: 12 }),
    minutes: t.Number({ minimum: 5, maximum: 10080 }),
  }),
  // Energy summary (DECISIONS.md D35): live power, today/month kWh, demand -- of one team's meters
  // (teamId, e.g. the DMV team's TV) or of the whole org (no teamId). Same numbers as the Energy Center.
  t.Object({ type: t.Literal("energy"), title: t.String({ minLength: 1, maxLength: 120 }), teamId: t.Optional(t.Union([t.String({ format: "uuid" }), t.Null()])) }),
  // A message (announcements, wayfinding).
  t.Object({ type: t.Literal("text"), title: t.Optional(t.String({ maxLength: 120 })), body: t.String({ minLength: 1, maxLength: 2000 }) }),
]);

// The screen the dashboard is designed for (Tailwind's breakpoints at 16:9): lg 1024x576, xl 1280x720,
// 2xl 1536x864. The player lays it out on a canvas of that size and scales it to the screen, so what
// the editor previews is what every TV shows, whatever its resolution. Absent = fill the screen as is.
export const DESIGN_SIZES = ["lg", "xl", "2xl"] as const;
export const specSchema = t.Object({ widgets: t.Array(widgetSchema, { minItems: 1, maxItems: 6 }), size: t.Optional(oneOf(DESIGN_SIZES)) });

export type Widget = Static<typeof widgetSchema>;
export type DashboardSpec = Static<typeof specSchema>;

export const seriesSensorIds = (spec: unknown): string[] =>
  ((spec as DashboardSpec | null)?.widgets ?? []).flatMap((w) => (w.type === "series" ? w.sensorIds : []));

// The energy slices a playlist shows: team ids, "org" for a widget without a team.
export const energySlices = (spec: unknown): string[] =>
  ((spec as DashboardSpec | null)?.widgets ?? []).flatMap((w) => (w.type === "energy" ? [w.teamId ?? "org"] : []));
