// Public share links (DECISIONS.md D10/D11) -- no session, the token is the only credential, and
// it unlocks exactly one public dashboard:
//
//   GET /api/shares/:token                         -> { kind: "dashboard", title, org, spec } -- or, for a Safety
//                                                     panel link (D76), { kind: "safety", system, org }
//   GET /api/shares/:token/series?widget=N         -> initial points for series widget N
//   GET /api/shares/:token/safety/:system/panel    -> a Safety panel link's panel data (D76)
//   GET /api/shares/:token/nats                    -> live feed credentials: sentinel creds + zp1_{token}
//                                                     (services/nats-auth grants pub.{dashboard}.> only)
import { Elysia, t } from "elysia";
import { natsWsUrl } from "../lib/public-url";
import { subjectToken } from "@zc8/types";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "../db/client";
import { sensors } from "../db/schema";
import { seriesSensorIds } from "../kiosk/spec";
import { resolveShare } from "../kiosk/shares";
import { resolvePanelShare } from "../safety/shares";
import { querySensorSeries } from "../kiosk/series";
import { safetyCommitteeFor } from "../safety/db";
import { buildPanel } from "../safety/panel";
import { setting } from "../settings/store";

const tokenParam = t.Object({ token: t.String() });
const notFound = (set: { status?: number | string }) => {
  set.status = 404;
  return { error: "this link is invalid, expired or was revoked" };
};

export const shareRoutes = new Elysia()
  .get(
    "/api/shares/:token",
    async ({ params, set }) => {
      set.headers["cache-control"] = "no-store";
      const s = await resolveShare(params.token);
      if (!s) {
        const p = await resolvePanelShare(params.token);
        return p ? { kind: "safety", system: p.system, org: { name: p.orgName } } : notFound(set);
      }
      // Live points (pub.*) carry device + sensor_type; the spec references sensor ids -- this map
      // lets the viewer put each live point on the right line.
      const ids = [...new Set(seriesSensorIds(s.spec))];
      const rows = ids.length
        ? await db.select({ id: sensors.id, device: sensors.device_id, type: sensors.sensor_type }).from(sensors).where(and(inArray(sensors.id, ids), eq(sensors.organization_id, s.orgId)))
        : [];
      return {
        kind: "dashboard",
        title: s.title,
        org: { name: s.orgName },
        dashboard: subjectToken(s.dashboardId),
        spec: s.spec,
        sensors: rows.map((r) => ({ id: r.id, device: subjectToken(r.device), sensor_type: r.type })),
      };
    },
    { params: tokenParam, detail: { summary: "A shared dashboard's spec", tags: ["shares"] } },
  )
  .get(
    "/api/shares/:token/series",
    async ({ params, query, set }) => {
      const s = await resolveShare(params.token);
      if (!s) return notFound(set);
      const w = s.spec.widgets[query.widget];
      if (!w || w.type !== "series") return notFound(set);
      return querySensorSeries(s.orgSlug, s.orgId, w.sensorIds, w.minutes);
    },
    { params: tokenParam, query: t.Object({ widget: t.Number({ minimum: 0 }) }), detail: { summary: "Initial points for a shared series widget", tags: ["shares"] } },
  )
  .get(
    "/api/shares/:token/safety/:system/panel",
    async ({ params, query, set }) => {
      const p = await resolvePanelShare(params.token);
      if (!p || p.system !== params.system) return notFound(set);
      return buildPanel(await safetyCommitteeFor(p.orgId), params.system, query.year, query.month);
    },
    {
      params: t.Object({ token: t.String(), system: t.Union([t.Literal("work"), t.Literal("public")]) }),
      query: t.Object({ year: t.Number(), month: t.Number() }),
      detail: { summary: "Safety panel data for a Safety panel link", tags: ["shares"] },
    },
  )
  .get(
    "/api/shares/:token/nats",
    async ({ params, set }) => {
      const s = await resolveShare(params.token);
      if (!s) return notFound(set);
      const sentinelCreds = setting("nats.sentinelCreds");
      if (!sentinelCreds) {
        set.status = 503;
        return { error: "live updates not configured on this API" };
      }
      // The sentinel carries no permissions of its own; the share token is what nats-auth resolves.
      return {
        sentinelCreds,
        token: `zp1_${params.token}`,
        wsUrl: natsWsUrl(),
        subject: `pub.${subjectToken(s.dashboardId)}.>`,
      };
    },
    { params: tokenParam, detail: { summary: "Live-feed credentials for a shared dashboard", tags: ["shares"] } },
  );
