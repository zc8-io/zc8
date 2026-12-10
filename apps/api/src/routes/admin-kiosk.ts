// Displays app management (DECISIONS.md D9-D11): pair TVs by code, assign playlists, manage
// dashboards (spec v1, src/displays/spec.ts) and playlists. Gated like every app: the "displays"
// app in the URL's org (src/access/guard.ts) -- org admins, or any team it's enabled for.
//
// A "display" row is a PLAYER (the paired PC/Pi); its monitors are SCREENS (D49), each with a wall
// cell, a shape and content.
//   GET    /api/orgs/:org/admin/kiosk        players (+ screens, detected monitors) + playlists + dashboards + sensor picker
//   POST   /api/orgs/:org/kiosk/pair         { code, name, dashboard_id?, playlist_id? }  one screen per reported monitor
//   POST   /api/orgs/:org/kiosk/:id/screens  { name?, col?, row? }   add a screen (max 16)
//   PATCH  /api/orgs/:org/screens/:id           { name?, col?, row?, aspect_w?, aspect_h?, orientation?, rotation?, monitor?, dashboard_id?, playlist_id? }
//   DELETE /api/orgs/:org/screens/:id
//   PATCH  /api/orgs/:org/kiosk/:id          { name?, playlist_id?, site_asset_id? }
//   DELETE /api/orgs/:org/kiosk/:id          (its token stops working immediately)
//   GET    /api/orgs/:org/kiosk/:id/events   the agent's online/offline/version history (D50)
//   POST   /api/orgs/:org/dashboards            { title, spec, visibility? }
//   PATCH  /api/orgs/:org/dashboards/:id        { title?, spec?, visibility? }
//   DELETE /api/orgs/:org/dashboards/:id
//   POST   /api/orgs/:org/playlists             { name }
//   PUT    /api/orgs/:org/playlists/:id/items   { items: [{ dashboard_id | page, duration_sec }] }  (replace; page = an app page, D76)
//   DELETE /api/orgs/:org/playlists/:id
//   POST   /api/orgs/:org/kiosk/takeover     { url, label?, displayIds? }  every screen of those players (default: all)
//                                               shows url until cleared (D72)
//   DELETE /api/orgs/:org/kiosk/takeover     { displayIds? }               back to normal (default: all)
//   GET    /api/orgs/:org/dashboards/:id/shares          share links (never the tokens)
//   POST   /api/orgs/:org/dashboards/:id/shares          { label?, expires_days? } -> { token, path } once; makes it public
//   DELETE /api/orgs/:org/dashboards/:id/shares/:shareId revoke
import { Elysia, t } from "elysia";
import { createHash, randomBytes } from "node:crypto";
import { and, asc, desc, eq, gt, inArray, isNull } from "drizzle-orm";
import { subjectToken } from "@zc8/types";
import { db } from "../db/client";
import { isDenied, resolveAccess } from "../access/guard";

async function requireOrgAdmin(request: Request, set: { status?: number | string }, orgSlug: string) {
  const access = await resolveAccess(request, ["kiosk"], { orgParam: "org" }, { org: orgSlug });
  if (isDenied(access)) {
    set.status = access.status;
    return { error: access.error } as const;
  }
  if (access.kind !== "user") {
    set.status = 400;
    return { error: "displays management is per user/org" } as const;
  }
  return { org: { id: access.orgId, slug: access.orgSlug }, userId: access.userId } as const;
}
import { checkLimit } from "../billing/limits";
import { encryptSecret } from "../lib/secrets";
import { slugify } from "../lib/slug";
import { AGENT_COMMANDS, agentCommand, pushPlayerState } from "../kiosk/agent";
import { assets, devices, sensors } from "../db/schema";
import { dashboardShares, dashboards, playerPairings, players, playlistItems, playlists, screens, KIOSK_PAGES, DASHBOARD_VISIBILITIES, MAX_SCREENS, SCREEN_ORIENTATIONS, WALL_SIZE, type Monitor } from "../db/kiosk/schema";
import { freeCell, layoutFromMonitors } from "../kiosk/screens";
import { shareTokenHash } from "../kiosk/shares";
import { energySlices, seriesSensorIds, specSchema } from "../kiosk/spec";
import { projects } from "../db/projects/schema";
import { oneOf } from "../lib/one-of";
import { agentEvents } from "../db/fleet/schema";

function pgCode(err: unknown): string | undefined {
  return (err as { cause?: { errno?: string } } | null)?.cause?.errno;
}

// Every sensor (and every energy widget's team) a spec references must be this org's.
async function foreignSensors(orgId: string, spec: unknown): Promise<string[]> {
  const teamIds = [...new Set(energySlices(spec).filter((x) => x !== "org"))];
  if (teamIds.length) {
    const own = new Set((await db.select({ id: projects.id }).from(projects).where(and(inArray(projects.id, teamIds), eq(projects.organizationId, orgId)))).map((r) => r.id));
    const bad = teamIds.filter((id) => !own.has(id));
    if (bad.length) return bad;
  }
  const ids = [...new Set(seriesSensorIds(spec))];
  if (!ids.length) return [];
  const own = await db.select({ id: sensors.id }).from(sensors).where(and(inArray(sensors.id, ids), eq(sensors.organization_id, orgId)));
  const ok = new Set(own.map((r) => r.id));
  return ids.filter((id) => !ok.has(id));
}

const orgParam = t.Object({ org: t.String() });
const notFound = (set: { status?: number | string }, error: string) => {
  set.status = 404;
  return { error };
};
const idParams = t.Object({ org: t.String(), id: t.String({ format: "uuid" }) });

export const adminKioskRoutes = new Elysia()
  .get(
    "/api/orgs/:org/admin/kiosk",
    async ({ request, set, params }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      const orgId = ctx.org.id;
      const [ds, scr, pls, items, dbs, sensorRows, assetRows] = await Promise.all([
        db.select().from(players).where(eq(players.organizationId, orgId)).orderBy(asc(players.name)),
        db.select().from(screens).where(eq(screens.organizationId, orgId)).orderBy(asc(screens.row), asc(screens.col)),
        db.select().from(playlists).where(eq(playlists.organizationId, orgId)).orderBy(asc(playlists.name)),
        db
          .select({ playlistId: playlistItems.playlistId, dashboardId: playlistItems.dashboardId, page: playlistItems.page, position: playlistItems.position, durationSec: playlistItems.durationSec })
          .from(playlistItems)
          .innerJoin(playlists, eq(playlists.id, playlistItems.playlistId))
          .where(eq(playlists.organizationId, orgId))
          .orderBy(asc(playlistItems.position)),
        db.select().from(dashboards).where(eq(dashboards.organizationId, orgId)).orderBy(asc(dashboards.title)),
        db
          .select({ id: sensors.id, type: sensors.sensor_type, name: sensors.sensor_name, model: devices.device_model, serial: devices.serial_number, devEui: devices.dev_eui })
          .from(sensors)
          .innerJoin(devices, eq(devices.id, sensors.device_id))
          .where(eq(sensors.organization_id, orgId))
          .orderBy(asc(devices.device_model), asc(sensors.sensor_type)),
        db.select({ id: assets.id, name: assets.asset_name }).from(assets).where(eq(assets.organization_id, orgId)).orderBy(asc(assets.asset_name)),
      ]);
      // Teams, for the energy widget's slice picker.
      const teamRows = await db.select({ id: projects.id, slug: projects.slug, name: projects.displayName }).from(projects).where(eq(projects.organizationId, orgId)).orderBy(asc(projects.slug));
      return {
        players: ds.map(({ tokenSha256, screenshot, ...d }) => ({
          ...d,
          paired: Boolean(tokenSha256),
          hasScreenshot: Boolean(screenshot),
          // monitors the agent last reported (heartbeat), for the "physical output" picker
          monitors: (Array.isArray((d.agentInfo as { monitors?: unknown } | null)?.monitors) ? (d.agentInfo as { monitors: Monitor[] }).monitors : []) as Monitor[],
          screens: scr.filter((x) => x.playerId === d.id),
        })),
        wall: { size: WALL_SIZE, maxScreens: MAX_SCREENS },
        playlists: pls.map((p) => ({ ...p, items: items.filter((i) => i.playlistId === p.id) })),
        dashboards: dbs,
        // app pages a screen or playlist can show (D76): the Safety app's lobby panels
        pages: KIOSK_PAGES,
        teams: teamRows.map((t) => ({ id: t.id, slug: t.slug, name: t.name.pt ?? t.name.en ?? t.slug })),
        sensors: sensorRows.map((s) => ({
          id: s.id,
          label: `${s.model.toUpperCase()} ${s.serial ?? s.devEui ?? ""} · ${s.name ?? s.type}`.replace(/\s+/g, " "),
          type: s.type,
        })),
        assets: assetRows,
      };
    },
    { params: orgParam, detail: { summary: "Org kiosk players, playlists, dashboards (admin)", tags: ["admin"] } },
  )
  .post(
    "/api/orgs/:org/kiosk/pair",
    async ({ request, set, params, body }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      const overLimit = await checkLimit(ctx.org.id, "players");
      if (overLimit) {
        set.status = 402;
        return { error: overLimit };
      }
      const [pairing] = await db
        .select()
        .from(playerPairings)
        .where(and(eq(playerPairings.code, body.code.replace(/\s/g, "")), isNull(playerPairings.playerId), gt(playerPairings.expiresAt, new Date())));
      if (!pairing) {
        set.status = 404;
        return { error: "no TV is showing that code (or it expired) -- check the screen" };
      }
      try {
        const display = await db.transaction(async (tx) => {
          const [d] = await tx
            .insert(players)
            .values({ organizationId: ctx.org.id, name: body.name, pairedAt: new Date(), agentInfo: pairing.info?.monitors ? { monitors: pairing.info.monitors } : null })
            .returning();
          // One screen per monitor the player reported, already placed on the wall (D49); one
          // screen when it couldn't tell (a plain browser on a TV).
          const cells = layoutFromMonitors(pairing.info?.monitors ?? []);
          const first = { dashboardId: body.dashboard_id || null, playlistId: body.dashboard_id ? null : body.playlist_id || null };
          await tx.insert(screens).values(
            (cells.length ? cells : [{ monitor: null as number | null, col: 0, row: 0, name: "Screen 1", aspectW: 16, aspectH: 9, orientation: "landscape" as const }]).map((c, i) => ({
              organizationId: ctx.org.id,
              playerId: d!.id,
              name: c.name,
              col: c.col,
              row: c.row,
              monitor: c.monitor,
              aspectW: c.aspectW,
              aspectH: c.aspectH,
              orientation: c.orientation,
              ...(i === 0 ? first : {}),
            })),
          );
          const secret = randomBytes(24).toString("hex");
          const token = `zk1_${subjectToken(d!.id)}_${secret}`; // kiosk player token (D75)
          await tx.update(players).set({ tokenSha256: createHash("sha256").update(secret).digest("hex") }).where(eq(players.id, d!.id));
          // Claimed: the TV picks the token up once with its pairing secret, then the row is deleted.
          const claimed = await tx
            .update(playerPairings)
            .set({ playerId: d!.id, tokenEnc: encryptSecret(token) })
            .where(and(eq(playerPairings.id, pairing.id), isNull(playerPairings.playerId)))
            .returning({ id: playerPairings.id });
          if (!claimed.length) throw new Error("ALREADY_CLAIMED");
          return d!;
        });
        set.status = 201;
        return { id: display.id, name: display.name };
      } catch (err) {
        if (err instanceof Error && err.message === "ALREADY_CLAIMED") {
          set.status = 409;
          return { error: "that code was just used by someone else" };
        }
        if (pgCode(err) === "23503") {
          set.status = 400;
          return { error: "playlist is not part of this organization" };
        }
        throw err;
      }
    },
    {
      params: orgParam,
      body: t.Object({ code: t.String({ pattern: "^\\s*\\d{3}\\s?\\d{3}\\s*$" }), name: t.String({ minLength: 1, maxLength: 120 }), playlist_id: t.Optional(t.Nullable(t.String())), dashboard_id: t.Optional(t.Nullable(t.String())) }),
      detail: { summary: "Pair a player by the code (or QR) on its screen", tags: ["admin"] },
    },
  )
  .patch(
    "/api/orgs/:org/kiosk/:id",
    async ({ request, set, params, body }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      try {
        const [row] = await db
          .update(players)
          .set({
            ...(body.name !== undefined ? { name: body.name } : {}),
            ...(body.playlist_id !== undefined ? { playlistId: body.playlist_id } : {}),
            ...(body.site_asset_id !== undefined ? { siteAssetId: body.site_asset_id } : {}),
          })
          .where(and(eq(players.id, params.id), eq(players.organizationId, ctx.org.id)))
          .returning({ id: players.id });
        if (!row) {
          set.status = 404;
          return { error: "display not found" };
        }
        void pushPlayerState(row.id);
        return { ok: true };
      } catch (err) {
        if (pgCode(err) === "23503") {
          set.status = 400;
          return { error: "playlist or asset is not part of this organization" };
        }
        throw err;
      }
    },
    {
      params: idParams,
      body: t.Object({
        name: t.Optional(t.String({ minLength: 1, maxLength: 120 })),
        playlist_id: t.Optional(t.Nullable(t.String())),
        site_asset_id: t.Optional(t.Nullable(t.String())),
      }),
      detail: { summary: "Rename / re-assign a display", tags: ["admin"] },
    },
  )
  // Screens of a player (D49): add, change (move = swap with whatever is in that cell), remove.
  .post(
    "/api/orgs/:org/kiosk/:id/screens",
    async ({ request, set, params, body }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      const [d] = await db.select({ id: players.id }).from(players).where(and(eq(players.id, params.id), eq(players.organizationId, ctx.org.id)));
      if (!d) return notFound(set, "player not found");
      const taken = await db.select({ col: screens.col, row: screens.row }).from(screens).where(eq(screens.playerId, d.id));
      const cell = body.col !== undefined && body.row !== undefined && !taken.some((x) => x.col === body.col && x.row === body.row) ? { col: body.col, row: body.row } : freeCell(taken);
      if (!cell || taken.length >= MAX_SCREENS) {
        set.status = 400;
        return { error: `a player drives at most ${MAX_SCREENS} screens` };
      }
      const [row] = await db
        .insert(screens)
        .values({ organizationId: ctx.org.id, playerId: d.id, name: body.name?.trim() || `Screen ${taken.length + 1}`, ...cell })
        .returning();
      void pushPlayerState(d.id);
      set.status = 201;
      return row;
    },
    {
      params: idParams,
      body: t.Object({ name: t.Optional(t.String({ maxLength: 60 })), col: t.Optional(t.Integer({ minimum: 0, maximum: WALL_SIZE - 1 })), row: t.Optional(t.Integer({ minimum: 0, maximum: WALL_SIZE - 1 })) }),
      detail: { summary: "Add a screen to a player's wall", tags: ["admin"] },
    },
  )
  .patch(
    "/api/orgs/:org/screens/:id",
    async ({ request, set, params, body }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      const [cur] = await db.select().from(screens).where(and(eq(screens.id, params.id), eq(screens.organizationId, ctx.org.id)));
      if (!cur) return notFound(set, "screen not found");
      // Content must be this org's (the foreign keys alone don't check the org).
      if (body.dashboard_id) {
        const [x] = await db.select({ id: dashboards.id }).from(dashboards).where(and(eq(dashboards.id, body.dashboard_id), eq(dashboards.organizationId, ctx.org.id)));
        if (!x) return notFound(set, "dashboard not found");
      }
      if (body.playlist_id) {
        const [x] = await db.select({ id: playlists.id }).from(playlists).where(and(eq(playlists.id, body.playlist_id), eq(playlists.organizationId, ctx.org.id)));
        if (!x) return notFound(set, "playlist not found");
      }
      // one content at a time: a dashboard, an app page (D76) or a playlist
      const content = body.page
        ? { page: body.page, dashboardId: null, playlistId: null }
        : body.dashboard_id !== undefined || body.playlist_id !== undefined || body.page === null
          ? { page: null, dashboardId: body.dashboard_id ?? null, playlistId: body.dashboard_id ? null : (body.playlist_id ?? null) }
          : {};
      const moving = body.col !== undefined && body.row !== undefined && (body.col !== cur.col || body.row !== cur.row);
      await db.transaction(async (tx) => {
        if (moving) {
          // Swap with the screen already in that cell (parked off-grid for a moment: unique cell).
          const [other] = await tx.select({ id: screens.id }).from(screens).where(and(eq(screens.playerId, cur.playerId), eq(screens.col, body.col!), eq(screens.row, body.row!)));
          if (other) {
            await tx.update(screens).set({ col: -1, row: -1 }).where(eq(screens.id, other.id));
            await tx.update(screens).set({ col: body.col!, row: body.row! }).where(eq(screens.id, cur.id));
            await tx.update(screens).set({ col: cur.col, row: cur.row }).where(eq(screens.id, other.id));
          } else await tx.update(screens).set({ col: body.col!, row: body.row! }).where(eq(screens.id, cur.id));
        }
        await tx
          .update(screens)
          .set({
            ...(body.name !== undefined ? { name: body.name.trim() || cur.name } : {}),
            ...(body.aspect_w !== undefined ? { aspectW: body.aspect_w } : {}),
            ...(body.aspect_h !== undefined ? { aspectH: body.aspect_h } : {}),
            ...(body.orientation !== undefined ? { orientation: body.orientation } : {}),
            ...(body.rotation !== undefined ? { rotation: body.rotation } : {}),
            ...(body.monitor !== undefined ? { monitor: body.monitor } : {}),
            ...content,
            updatedAt: new Date(),
          })
          .where(eq(screens.id, cur.id));
      });
      void pushPlayerState(cur.playerId);
      return { ok: true };
    },
    {
      params: idParams,
      body: t.Object({
        name: t.Optional(t.String({ maxLength: 60 })),
        col: t.Optional(t.Integer({ minimum: 0, maximum: WALL_SIZE - 1 })),
        row: t.Optional(t.Integer({ minimum: 0, maximum: WALL_SIZE - 1 })),
        aspect_w: t.Optional(t.Integer({ minimum: 1, maximum: 100 })),
        aspect_h: t.Optional(t.Integer({ minimum: 1, maximum: 100 })),
        orientation: t.Optional(oneOf(SCREEN_ORIENTATIONS)),
        rotation: t.Optional(t.Union([t.Literal(0), t.Literal(90), t.Literal(180), t.Literal(270)])),
        monitor: t.Optional(t.Nullable(t.Integer({ minimum: 0, maximum: MAX_SCREENS - 1 }))),
        dashboard_id: t.Optional(t.Nullable(t.String({ format: "uuid" }))),
        playlist_id: t.Optional(t.Nullable(t.String({ format: "uuid" }))),
        page: t.Optional(t.Nullable(oneOf(KIOSK_PAGES))),
      }),
      detail: { summary: "Change a screen: name, wall cell, shape, output, content", tags: ["admin"] },
    },
  )
  .delete(
    "/api/orgs/:org/screens/:id",
    async ({ request, set, params }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      const [row] = await db.delete(screens).where(and(eq(screens.id, params.id), eq(screens.organizationId, ctx.org.id))).returning({ displayId: screens.playerId });
      if (!row) return notFound(set, "screen not found");
      void pushPlayerState(row.displayId);
      return { ok: true };
    },
    { params: idParams, detail: { summary: "Remove a screen from a player's wall", tags: ["admin"] } },
  )
  // Takeover (D72): one URL on every screen of the org's players (or the chosen ones) until cleared.
  .post(
    "/api/orgs/:org/kiosk/takeover",
    async ({ request, set, params, body: b }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      const where = b.displayIds?.length ? and(eq(players.organizationId, ctx.org.id), inArray(players.id, b.displayIds)) : eq(players.organizationId, ctx.org.id);
      const takeover = { url: b.url, startedAt: new Date().toISOString(), startedBy: ctx.userId, ...(b.label ? { label: b.label } : {}) };
      const rows = await db.update(players).set({ takeover }).where(where).returning({ id: players.id });
      await Promise.all(rows.map((r) => pushPlayerState(r.id)));
      return { players: rows.length, takeover };
    },
    {
      params: t.Object({ org: t.String() }),
      body: t.Object({
        url: t.String({ minLength: 10, maxLength: 2000, pattern: "^https?://" }),
        label: t.Optional(t.String({ maxLength: 120 })),
        displayIds: t.Optional(t.Array(t.String({ format: "uuid" }), { maxItems: 1000 })),
      }),
      detail: { summary: "Show one URL on every screen of the players until cleared", tags: ["admin"] },
    },
  )
  .delete(
    "/api/orgs/:org/kiosk/takeover",
    async ({ request, set, params, body: b }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      const where = b?.displayIds?.length ? and(eq(players.organizationId, ctx.org.id), inArray(players.id, b.displayIds)) : eq(players.organizationId, ctx.org.id);
      const rows = await db.update(players).set({ takeover: null }).where(where).returning({ id: players.id });
      await Promise.all(rows.map((r) => pushPlayerState(r.id)));
      return { players: rows.length };
    },
    {
      params: t.Object({ org: t.String() }),
      body: t.Optional(t.Object({ displayIds: t.Optional(t.Array(t.String({ format: "uuid" }), { maxItems: 1000 })) })),
      detail: { summary: "Takeover off: the players go back to their own content", tags: ["admin"] },
    },
  )
  // Display agent (DECISIONS.md D34): commands over NATS, and its last screenshot.
  .post(
    "/api/orgs/:org/kiosk/:id/agent/:command",
    async ({ request, set, params }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      const [d] = await db.select({ id: players.id }).from(players).where(and(eq(players.id, params.id), eq(players.organizationId, ctx.org.id)));
      if (!d) {
        set.status = 404;
        return { error: "display not found" };
      }
      const r = await agentCommand(ctx.org.id, d.id, params.command);
      if (!r.ok) set.status = 502;
      return r;
    },
    {
      params: t.Object({ org: t.String(), id: t.String({ format: "uuid" }), command: t.Union(AGENT_COMMANDS.map((c) => t.Literal(c))) }),
      detail: { summary: "Send a command to a display's agent", tags: ["admin"] },
    },
  )
  .get(
    "/api/orgs/:org/kiosk/:id/screenshot",
    async ({ request, set, params }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      const [d] = await db.select({ shot: players.screenshot, at: players.screenshotAt }).from(players).where(and(eq(players.id, params.id), eq(players.organizationId, ctx.org.id)));
      if (!d?.shot) {
        set.status = 404;
        return { error: "no screenshot yet" };
      }
      return { image: d.shot, at: d.at };
    },
    { params: idParams, detail: { summary: "A display's last agent screenshot", tags: ["admin"] } },
  )
  .delete(
    "/api/orgs/:org/kiosk/:id",
    async ({ request, set, params }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      const [row] = await db
        .delete(players)
        .where(and(eq(players.id, params.id), eq(players.organizationId, ctx.org.id)))
        .returning({ id: players.id });
      if (!row) {
        set.status = 404;
        return { error: "display not found" };
      }
      await db.delete(agentEvents).where(and(eq(agentEvents.agentKind, "kiosk"), eq(agentEvents.agentId, row.id), eq(agentEvents.organizationId, ctx.org.id)));
      return { ok: true };
    },
    { params: idParams, detail: { summary: "Remove a display (revokes its token)", tags: ["admin"] } },
  )
  .get(
    "/api/orgs/:org/kiosk/:id/events",
    async ({ request, set, params, query }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      const [d] = await db.select({ id: players.id }).from(players).where(and(eq(players.id, params.id), eq(players.organizationId, ctx.org.id)));
      if (!d) return notFound(set, "display not found");
      return db
        .select({ kind: agentEvents.kind, at: agentEvents.at, detail: agentEvents.detail })
        .from(agentEvents)
        .where(and(eq(agentEvents.agentKind, "kiosk"), eq(agentEvents.agentId, d.id), eq(agentEvents.organizationId, ctx.org.id)))
        .orderBy(desc(agentEvents.at))
        .limit(Math.min(Number(query.limit ?? 50) || 50, 500));
    },
    { params: idParams, query: t.Object({ limit: t.Optional(t.String()) }), detail: { summary: "A player agent's online/offline/version history", tags: ["admin"] } },
  )
  .post(
    "/api/orgs/:org/dashboards",
    async ({ request, set, params, body }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      const foreign = await foreignSensors(ctx.org.id, body.spec);
      if (foreign.length) {
        set.status = 400;
        return { error: `sensors or teams not in this organization: ${foreign.join(", ")}` };
      }
      try {
        const [row] = await db
          .insert(dashboards)
          .values({
            organizationId: ctx.org.id,
            slug: slugify(body.title),
            title: body.title,
            spec: body.spec,
            visibility: body.visibility ?? "org",
            createdBy: ctx.userId,
          })
          .returning({ id: dashboards.id });
        set.status = 201;
        return row;
      } catch (err) {
        if (pgCode(err) === "23505") {
          set.status = 409;
          return { error: "a dashboard with that title already exists" };
        }
        throw err;
      }
    },
    {
      params: orgParam,
      body: t.Object({ title: t.String({ minLength: 1, maxLength: 120 }), spec: specSchema, visibility: t.Optional(oneOf(DASHBOARD_VISIBILITIES)) }),
      detail: { summary: "Create a dashboard", tags: ["admin"] },
    },
  )
  .patch(
    "/api/orgs/:org/dashboards/:id",
    async ({ request, set, params, body }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      if (body.spec) {
        const foreign = await foreignSensors(ctx.org.id, body.spec);
        if (foreign.length) {
          set.status = 400;
          return { error: `sensors or teams not in this organization: ${foreign.join(", ")}` };
        }
      }
      const [row] = await db
        .update(dashboards)
        .set({
          ...(body.title ? { title: body.title, slug: slugify(body.title) } : {}),
          ...(body.spec ? { spec: body.spec } : {}),
          ...(body.visibility ? { visibility: body.visibility } : {}),
          updatedAt: new Date(),
        })
        .where(and(eq(dashboards.id, params.id), eq(dashboards.organizationId, ctx.org.id)))
        .returning({ id: dashboards.id });
      if (!row) {
        set.status = 404;
        return { error: "dashboard not found" };
      }
      return { ok: true };
    },
    {
      params: idParams,
      body: t.Object({ title: t.Optional(t.String({ minLength: 1, maxLength: 120 })), spec: t.Optional(specSchema), visibility: t.Optional(oneOf(DASHBOARD_VISIBILITIES)) }),
      detail: { summary: "Update a dashboard", tags: ["admin"] },
    },
  )
  .delete(
    "/api/orgs/:org/dashboards/:id",
    async ({ request, set, params }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      const [row] = await db
        .delete(dashboards)
        .where(and(eq(dashboards.id, params.id), eq(dashboards.organizationId, ctx.org.id)))
        .returning({ id: dashboards.id });
      if (!row) {
        set.status = 404;
        return { error: "dashboard not found" };
      }
      return { ok: true };
    },
    { params: idParams, detail: { summary: "Delete a dashboard", tags: ["admin"] } },
  )
  .post(
    "/api/orgs/:org/playlists",
    async ({ request, set, params, body }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      const [row] = await db.insert(playlists).values({ organizationId: ctx.org.id, name: body.name }).returning({ id: playlists.id });
      set.status = 201;
      return row;
    },
    { params: orgParam, body: t.Object({ name: t.String({ minLength: 1, maxLength: 120 }) }), detail: { summary: "Create a playlist", tags: ["admin"] } },
  )
  .put(
    "/api/orgs/:org/playlists/:id/items",
    async ({ request, set, params, body }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      const [pl] = await db.select({ id: playlists.id }).from(playlists).where(and(eq(playlists.id, params.id), eq(playlists.organizationId, ctx.org.id)));
      if (!pl) {
        set.status = 404;
        return { error: "playlist not found" };
      }
      if (body.items.some((i) => !i.dashboard_id === !i.page)) {
        set.status = 400;
        return { error: "each item is a dashboard or an app page" };
      }
      const ids = [...new Set(body.items.flatMap((i) => (i.dashboard_id ? [i.dashboard_id] : [])))];
      const own = ids.length
        ? await db.select({ id: dashboards.id }).from(dashboards).where(and(inArray(dashboards.id, ids), eq(dashboards.organizationId, ctx.org.id)))
        : [];
      if (own.length !== ids.length) {
        set.status = 400;
        return { error: "every dashboard must belong to this organization" };
      }
      await db.transaction(async (tx) => {
        await tx.delete(playlistItems).where(eq(playlistItems.playlistId, pl.id));
        if (body.items.length) {
          await tx.insert(playlistItems).values(body.items.map((i, position) => ({ playlistId: pl.id, dashboardId: i.dashboard_id ?? null, page: i.page ?? null, position, durationSec: i.duration_sec })));
        }
      });
      return { ok: true };
    },
    {
      params: idParams,
      body: t.Object({ items: t.Array(t.Object({ dashboard_id: t.Optional(t.String({ format: "uuid" })), page: t.Optional(oneOf(KIOSK_PAGES)), duration_sec: t.Number({ minimum: 5, maximum: 3600 }) }), { maxItems: 50 }) }),
      detail: { summary: "Set a playlist's dashboards (replace)", tags: ["admin"] },
    },
  )
  .delete(
    "/api/orgs/:org/playlists/:id",
    async ({ request, set, params }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      const [row] = await db
        .delete(playlists)
        .where(and(eq(playlists.id, params.id), eq(playlists.organizationId, ctx.org.id)))
        .returning({ id: playlists.id });
      if (!row) {
        set.status = 404;
        return { error: "playlist not found" };
      }
      return { ok: true };
    },
    { params: idParams, detail: { summary: "Delete a playlist", tags: ["admin"] } },
  )
  .get(
    "/api/orgs/:org/dashboards/:id/shares",
    async ({ request, set, params }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      return db
        .select({ id: dashboardShares.id, label: dashboardShares.label, createdAt: dashboardShares.createdAt, expiresAt: dashboardShares.expiresAt, revokedAt: dashboardShares.revokedAt })
        .from(dashboardShares)
        .where(and(eq(dashboardShares.dashboardId, params.id), eq(dashboardShares.organizationId, ctx.org.id)))
        .orderBy(asc(dashboardShares.createdAt));
    },
    { params: idParams, detail: { summary: "A dashboard's share links", tags: ["admin"] } },
  )
  .post(
    "/api/orgs/:org/dashboards/:id/shares",
    async ({ request, set, params, body }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      const [dash] = await db.select({ id: dashboards.id }).from(dashboards).where(and(eq(dashboards.id, params.id), eq(dashboards.organizationId, ctx.org.id)));
      if (!dash) {
        set.status = 404;
        return { error: "dashboard not found" };
      }
      const token = randomBytes(24).toString("hex"); // 48 hex chars
      const [share] = await db.transaction(async (tx) => {
        // A share link is a public link: the dashboard becomes public (and stays so until changed).
        await tx.update(dashboards).set({ visibility: "public", updatedAt: new Date() }).where(eq(dashboards.id, dash.id));
        return tx
          .insert(dashboardShares)
          .values({
            organizationId: ctx.org.id,
            dashboardId: dash.id,
            tokenSha256: shareTokenHash(token),
            label: body.label ?? null,
            expiresAt: body.expires_days ? new Date(Date.now() + body.expires_days * 86_400_000) : null,
            createdBy: ctx.userId,
          })
          .returning({ id: dashboardShares.id });
      });
      set.status = 201;
      set.headers["cache-control"] = "no-store";
      return { id: share!.id, token, path: `/s/${token}` };
    },
    {
      params: idParams,
      body: t.Object({ label: t.Optional(t.String({ maxLength: 120 })), expires_days: t.Optional(t.Number({ minimum: 1, maximum: 3650 })) }),
      detail: { summary: "Create a public share link (token shown once)", tags: ["admin"] },
    },
  )
  .delete(
    "/api/orgs/:org/dashboards/:id/shares/:shareId",
    async ({ request, set, params }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      const [row] = await db
        .update(dashboardShares)
        .set({ revokedAt: new Date() })
        .where(and(eq(dashboardShares.id, params.shareId), eq(dashboardShares.dashboardId, params.id), eq(dashboardShares.organizationId, ctx.org.id)))
        .returning({ id: dashboardShares.id });
      if (!row) {
        set.status = 404;
        return { error: "share not found" };
      }
      return { ok: true };
    },
    { params: t.Object({ org: t.String(), id: t.String({ format: "uuid" }), shareId: t.String({ format: "uuid" }) }), detail: { summary: "Revoke a share link", tags: ["admin"] } },
  );
