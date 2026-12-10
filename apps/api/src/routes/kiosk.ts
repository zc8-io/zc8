// TV-side display endpoints (DECISIONS.md D9-D11). No user session anywhere: an unpaired TV
// pairs with a code, then authenticates as the display itself (src/displays/auth.ts).
//
//   POST /api/kiosk/pairings  { monitors?, hostname?, agent? } -> { id, code, secret, expires_at }   (player)
//   GET  /api/kiosk/pairings/:id  X-Pairing-Secret -> { status: "pending" } | { status: "paired", token }
//   GET  /api/kiosk/me?screen={id}                -> the player, its org, that screen and what it shows
//                                                      (no screen = the first one: a single TV / old agents)
//   GET  /api/kiosk/me/screens                    -> every screen of the player (the agent opens one
//                                                      browser window per screen on its monitor, D49)
//   GET  /api/kiosk/me/safety/:system/panel       -> safety panel data for the display's org
//   GET  /api/kiosk/me/series?sensors=a,b&minutes=N -> points for sensors its playlist shows
//   GET  /api/kiosk/me/energy?team={id|org}       -> energy summary for an energy widget it shows (D35)
//   GET  /api/kiosk/me/live                       -> live feed for its pages (D97): sentinel creds + NATS URL
//                                                     (the page logs in with its own zk1_ token; services/nats-auth
//                                                     grants pub.{dashboard}.> for the dashboards its screens show)
//                                                     and the sensor map that puts each live point on its line
//
// A player only ever reads its own org's data, and for series only the sensors referenced by the
// dashboards its screens show -- a leaked token exposes lobby screens, nothing more.
import { Elysia, t } from "elysia";
import { teamDeviceScope } from "../access/app-view";
import { agentBootstrap } from "../kiosk/agent";
import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { and, eq, inArray, lt } from "drizzle-orm";
import { db } from "../db/client";
import { playerPairings, players } from "../db/kiosk/schema";
import { playerPages, playerScreens, playerSpecs, screenItems } from "../kiosk/screens";
import { decryptSecret } from "../lib/secrets";
import { authenticatePlayer } from "../kiosk/auth";
import { energySlices, seriesSensorIds } from "../kiosk/spec";
import { energyOverview } from "../energy/overview";
import { querySensorSeries } from "../kiosk/series";
import { safetyCommitteeFor } from "../safety/db";
import { buildPanel } from "../safety/panel";
import { setting } from "../settings/store";
import { natsWsUrl } from "../lib/public-url";
import { subjectToken } from "@zc8/types";
import { sensors } from "../db/schema";

const PAIRING_TTL_MS = 15 * 60_000;
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

// The specs a player's data endpoints may serve: everything any of its screens shows.
const allowedSpecs = (playerId: string) => playerSpecs(playerId);

const monitorT = t.Object({ name: t.Optional(t.String({ maxLength: 60 })), x: t.Number(), y: t.Number(), width: t.Number({ minimum: 1, maximum: 20000 }), height: t.Number({ minimum: 1, maximum: 20000 }), primary: t.Optional(t.Boolean()) });

export const kioskRoutes = new Elysia()
  .post(
    "/api/kiosk/pairings",
    async ({ set, body }) => {
      // Opportunistic cleanup of abandoned attempts.
      await db.delete(playerPairings).where(lt(playerPairings.expiresAt, new Date(Date.now() - 60 * 60_000)));
      const secret = randomBytes(24).toString("hex");
      for (let attempt = 0; attempt < 5; attempt++) {
        const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
        const [row] = await db
          .insert(playerPairings)
          .values({ code, secretSha256: sha256(secret), expiresAt: new Date(Date.now() + PAIRING_TTL_MS), info: body ? { monitors: body.monitors, hostname: body.hostname, agent: body.agent } : null })
          .onConflictDoNothing()
          .returning({ id: playerPairings.id, code: playerPairings.code, expiresAt: playerPairings.expiresAt });
        if (row) {
          set.status = 201;
          return { id: row.id, code: row.code, secret, expires_at: row.expiresAt };
        }
      }
      set.status = 503;
      return { error: "could not allocate a pairing code, retry" };
    },
    {
      // What the player can tell about itself: its monitors become its screens when it's paired.
      body: t.Optional(t.Object({ monitors: t.Optional(t.Array(monitorT, { maxItems: 16 })), hostname: t.Optional(t.String({ maxLength: 120 })), agent: t.Optional(t.String({ maxLength: 40 })) })),
      detail: { summary: "Start pairing a player (shows the returned code)", tags: ["kiosk"] },
    },
  )
  .get(
    "/api/kiosk/pairings/:id",
    async ({ params, request, set }) => {
      const [p] = await db.select().from(playerPairings).where(eq(playerPairings.id, params.id)).catch(() => []);
      const secret = request.headers.get("x-pairing-secret") ?? "";
      const ok = p && timingSafeEqual(Buffer.from(sha256(secret)), Buffer.from(p.secretSha256));
      if (!p || !ok) {
        set.status = 404;
        return { error: "not found" };
      }
      if (p.tokenEnc && p.playerId) {
        const token = decryptSecret(p.tokenEnc);
        await db.delete(playerPairings).where(eq(playerPairings.id, p.id)); // token handed out exactly once
        set.headers["cache-control"] = "no-store";
        return { status: "paired", token };
      }
      if (p.expiresAt < new Date()) {
        set.status = 410;
        return { error: "pairing code expired, start again" };
      }
      return { status: "pending", expires_at: p.expiresAt };
    },
    { params: t.Object({ id: t.String({ format: "uuid" }) }), detail: { summary: "Poll a pairing (TV)", tags: ["kiosk"] } },
  )
  .get(
    "/api/kiosk/me/agent",
    async ({ request, set }) => {
      const d = await authenticatePlayer(request.headers.get("authorization"));
      if (!d) {
        set.status = 401;
        return { error: "unpaired or revoked display" };
      }
      return agentBootstrap(d.id, d.organizationId);
    },
    { detail: { summary: "What the kiosk player agent needs to connect to NATS (player token)", tags: ["kiosk"] } },
  )
  .get(
    "/api/kiosk/me",
    async ({ request, set, query }) => {
      const d = await authenticatePlayer(request.headers.get("authorization"));
      if (!d) {
        set.status = 401;
        return { error: "unpaired or revoked display" };
      }
      const list = await playerScreens(d.id);
      const screen = query.screen ? list.find((x) => x.id === query.screen) : list[0];
      if (query.screen && !screen) {
        set.status = 404;
        return { error: "this screen isn't one of this player's" };
      }
      const items = screen ? await screenItems(screen) : [];
      return {
        display: { id: d.id, name: d.name },
        // D72: while set, the page shows this URL instead of the playlist (players without the agent)
        takeover: (await db.select({ takeover: players.takeover }).from(players).where(eq(players.id, d.id)))[0]?.takeover?.url ?? null,
        org: { slug: d.orgSlug, name: d.orgName },
        screen: screen ? { id: screen.id, name: screen.name, orientation: screen.orientation, rotation: screen.rotation, aspect: [screen.aspectW, screen.aspectH] } : null,
        // each item: a dashboard, or an app page the player renders itself (D76)
        playlist: items.map((x) => (x.page ? { page: x.page, duration_sec: x.durationSec } : { dashboard: { id: x.id, title: x.title, spec: x.spec }, duration_sec: x.durationSec })),
      };
    },
    { query: t.Object({ screen: t.Optional(t.String({ format: "uuid" })) }), detail: { summary: "One screen of the player and what it shows (player token)", tags: ["kiosk"] } },
  )
  .get(
    "/api/kiosk/me/screens",
    async ({ request, set }) => {
      const d = await authenticatePlayer(request.headers.get("authorization"));
      if (!d) {
        set.status = 401;
        return { error: "unpaired or revoked display" };
      }
      return {
        screens: (await playerScreens(d.id)).map((x) => ({ id: x.id, name: x.name, col: x.col, row: x.row, monitor: x.monitor, orientation: x.orientation, rotation: x.rotation, aspect: [x.aspectW, x.aspectH] })),
      };
    },
    { detail: { summary: "The player's screens (its agent opens one window per screen)", tags: ["kiosk"] } },
  )
  .get(
    "/api/kiosk/me/safety/:system/panel",
    async ({ request, params, query, set }) => {
      const d = await authenticatePlayer(request.headers.get("authorization"));
      if (!d) {
        set.status = 401;
        return { error: "unpaired or revoked display" };
      }
      // only a panel one of its screens shows (D76: the Safety app's page, not a dashboard widget)
      if (!(await playerPages(d.id)).has(`safety/${params.system}`)) {
        set.status = 403;
        return { error: "this safety panel isn't shown on this player's screens" };
      }
      return buildPanel(await safetyCommitteeFor(d.organizationId), params.system, query.year, query.month);
    },
    {
      params: t.Object({ system: t.Union([t.Literal("work"), t.Literal("public")]) }),
      query: t.Object({ year: t.Number(), month: t.Number() }),
      detail: { summary: "Safety panel data for the player's org (a panel page it shows)", tags: ["kiosk"] },
    },
  )
  .get(
    "/api/kiosk/me/series",
    async ({ request, query, set }) => {
      const d = await authenticatePlayer(request.headers.get("authorization"));
      if (!d) {
        set.status = 401;
        return { error: "unpaired or revoked display" };
      }
      const wanted = [...new Set(query.sensors.split(",").map((s) => s.trim()).filter(Boolean))];
      const allowed = new Set((await allowedSpecs(d.id)).flatMap((spec) => seriesSensorIds(spec)));
      if (!wanted.length || wanted.some((s) => !allowed.has(s))) {
        set.status = 403;
        return { error: "sensors not shown on this player's screens" };
      }
      return querySensorSeries(d.orgSlug, d.organizationId, wanted, query.minutes);
    },
    {
      query: t.Object({ sensors: t.String(), minutes: t.Number({ minimum: 5, maximum: 10080 }) }),
      detail: { summary: "Series for sensors in the player's playlist", tags: ["kiosk"] },
    },
  )
  .get(
    "/api/kiosk/me/live",
    async ({ request, set }) => {
      const d = await authenticatePlayer(request.headers.get("authorization"));
      if (!d) {
        set.status = 401;
        return { error: "unpaired or revoked display" };
      }
      const sentinelCreds = setting("nats.sentinelCreds");
      if (!sentinelCreds) {
        set.status = 503;
        return { error: "live updates not configured on this API" };
      }
      const ids = [...new Set((await allowedSpecs(d.id)).flatMap((spec) => seriesSensorIds(spec)))];
      const rows = ids.length
        ? await db.select({ id: sensors.id, device: sensors.device_id, type: sensors.sensor_type }).from(sensors).where(and(inArray(sensors.id, ids), eq(sensors.organization_id, d.organizationId)))
        : [];
      return { sentinelCreds, wsUrl: natsWsUrl(), sensors: rows.map((r) => ({ id: r.id, device: subjectToken(r.device), sensor_type: r.type })) };
    },
    { detail: { summary: "Live feed credentials and sensor map for the player's pages (player token)", tags: ["kiosk"] } },
  )
  .get(
    "/api/kiosk/me/energy",
    async ({ request, query, set }) => {
      const d = await authenticatePlayer(request.headers.get("authorization"));
      if (!d) {
        set.status = 401;
        return { error: "unpaired or revoked display" };
      }
      const allowed = new Set((await allowedSpecs(d.id)).flatMap((spec) => energySlices(spec)));
      if (!allowed.has(query.team)) {
        set.status = 403;
        return { error: "no energy widget for this slice in the player's playlist" };
      }
      // energyOverview returns its cached value untyped; a lobby screen needs only the headline
      // numbers -- not alarms or per-phase detail.
      const v = (await energyOverview({ orgId: d.organizationId, orgSlug: d.orgSlug }, [], await teamDeviceScope(d.organizationId, "energy", query.team === "org" ? null : query.team))) as { settings: { currency: string; contractedDemandKw: number | null }; updatedAt: string; meters: unknown[]; status: unknown; now: unknown; daily: unknown[]; demand: unknown; cost: { monthKwh: number; projectedKwh: number | null; monthCost: number | null } };
      return {
        updatedAt: v.updatedAt,
        currency: v.settings.currency,
        contractedDemandKw: v.settings.contractedDemandKw,
        meters: v.meters.length,
        status: v.status,
        now: v.now,
        daily: v.daily.slice(-14),
        demand: v.demand,
        month: { kwh: v.cost.monthKwh, projectedKwh: v.cost.projectedKwh, cost: v.cost.monthCost },
      };
    },
    {
      query: t.Object({ team: t.Union([t.Literal("org"), t.String({ format: "uuid" })]) }),
      detail: { summary: "Energy summary for an energy widget in the player's playlist", tags: ["kiosk"] },
    },
  );
