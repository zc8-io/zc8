// Smart Buildings, part 2 (DECISIONS.md D42): the PCs in each room and their software, the room
// schedule, and who runs the app. Places, plans and devices: src/routes/buildings.ts. A space = a room, zone or area (D94).
//
//   GET    /api/orgs/:org/buildings/computers                 every PC: room, status, software count
//   GET    /api/orgs/:org/buildings/computers/:id             one PC with its software
//   POST   /api/orgs/:org/buildings/computers                 { spaceId, name, hostname?, os?, notes? }   (admin managers)
//   PATCH  /api/orgs/:org/buildings/computers/:id             same fields
//   DELETE /api/orgs/:org/buildings/computers/:id
//   PUT    /api/orgs/:org/buildings/computers/:id/software    { items: [{ name, version?, publisher? }], copyTo?: [pc ids] }
//   POST   /api/orgs/:org/buildings/computers/:id/token       issue the agent token (shown once; replaces the old one)
//   DELETE /api/orgs/:org/buildings/computers/:id/token
//   POST   /api/buildings/agent/report                        the PC agent (Bearer zpc1_...): { inUse, hostname?, os?, software? }
//   GET    /api/orgs/:org/buildings/software?q=               "where is MATLAB": rooms, free PCs, the room's booking now
//   GET    /api/orgs/:org/buildings/bookings?from&to&space?   the schedule
//   POST   /api/orgs/:org/buildings/bookings                  { spaceId, title, notes?, startsAt, endsAt, repeatWeeks? }
//   PATCH  /api/orgs/:org/buildings/bookings/:id              { status: confirmed|rejected } (managers) | { title?, notes? }; ?series=1
//   DELETE /api/orgs/:org/buildings/bookings/:id?series=1     cancel (its author or a manager)
//   GET    /api/orgs/:org/buildings/access                    { audience, managers } (org owners/admins)
//   PUT    /api/orgs/:org/buildings/access
//
// "In use" is only what the agent saw (an active user session) within the last 15 minutes; with no
// agent it is unknown, never guessed. The agent sends no user names.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { GrantScope } from "@zc8/types";
import { teamGrants } from "../access/app-view";
import { grantRole, grantToMgr, MANAGER_ROLES } from "../buildings/access";
import { Elysia, t } from "elysia";
import { and, asc, eq, gt, inArray, lt, ne, or, sql } from "drizzle-orm";
import { bindTenant, db, ownerDb } from "../db/client";
import { user } from "../db/auth/schema";
import { orgApps, projects, teamApps } from "../db/projects/schema";
import { assets } from "../db/schema";
import { bookings, computers, placeDetails, software, SPACE_KINDS } from "../db/buildings/schema";
import { manages } from "../buildings/access";
import { rank } from "../buildings/search";
import { buildingsAccess as access, type Ctx } from "./buildings";
import { oneOf } from "../lib/one-of";

type Set = { status?: number | string };
export const PC_ONLINE_MS = 15 * 60_000;
const MEMBER_MAX_AHEAD_DAYS = 90;
const MEMBER_MAX_HOURS = 12;
const MEMBER_MAX_ACTIVE = 10;
const MAX_REPEAT_WEEKS = 30;

const id = t.String({ format: "uuid" });
const params = t.Object({ org: t.String(), id });
const deny = (set: Set, status: number, error: string) => {
  set.status = status;
  return { error };
};

// D94: a space -- a place people use: a room, a zone or an outdoor area (a soccer field takes bookings too).
async function roomOf(orgId: string, spaceId: string) {
  const [row] = await db
    .select({ id: assets.id, kind: assets.asset_type, name: assets.asset_name, team_id: assets.team_id, booking: placeDetails.booking })
    .from(assets)
    .leftJoin(placeDetails, eq(placeDetails.assetId, assets.id))
    .where(and(eq(assets.organization_id, orgId), eq(assets.id, spaceId), inArray(assets.asset_type, [...SPACE_KINDS])));
  return row;
}
const canAdmin = async (ctx: Ctx, spaceId: string) => manages(ctx, await ctx.chainOf(spaceId), "admin");
const canBook = async (ctx: Ctx, spaceId: string) => manages(ctx, await ctx.chainOf(spaceId), "bookings");

// ------------------------------------------------------------------ agent tokens
// zpc1_{computer id, 32 hex}_{secret}; only sha256(secret) is stored.
export function newPcToken(computerId: string) {
  const secret = randomBytes(24).toString("base64url");
  return { token: `zpc1_${computerId.replaceAll("-", "")}_${secret}`, hash: createHash("sha256").update(secret).digest("hex") };
}
export function parsePcToken(token: string): { computerId: string; secretHash: string } | null {
  const m = /^zpc1_([0-9a-f]{32})_([A-Za-z0-9_-]{20,64})$/.exec(token);
  if (!m) return null;
  const h = m[1]!;
  return { computerId: `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`, secretHash: createHash("sha256").update(m[2]!).digest("hex") };
}

const pcStatus = (c: { seenAt: Date | null; inUse: boolean | null }, now = Date.now()) => {
  const online = !!c.seenAt && now - c.seenAt.getTime() < PC_ONLINE_MS;
  return { online, inUse: online ? c.inUse : null };
};

const swItem = t.Object({ name: t.String({ minLength: 1, maxLength: 200 }), version: t.Optional(t.Union([t.String({ maxLength: 80 }), t.Null()])), publisher: t.Optional(t.Union([t.String({ maxLength: 120 }), t.Null()])) });
function dedupe<T extends { name: string }>(items: T[]): T[] {
  const seen = new Map<string, T>();
  for (const it of items) {
    const name = it.name.trim().slice(0, 200);
    if (name && !seen.has(name.toLowerCase())) seen.set(name.toLowerCase(), { ...it, name });
  }
  return [...seen.values()];
}

// ------------------------------------------------------------------ bookings
type Slot = { startsAt: Date; endsAt: Date };
async function conflicts(tx: typeof db, spaceId: string, slots: Slot[], exceptIds: string[] = []) {
  if (!slots.length) return [];
  return tx
    .select({ id: bookings.id, title: bookings.title, startsAt: bookings.startsAt, endsAt: bookings.endsAt })
    .from(bookings)
    .where(
      and(
        eq(bookings.spaceId, spaceId),
        eq(bookings.status, "confirmed"),
        exceptIds.length ? sql`${bookings.id} not in (${sql.join(exceptIds.map((x) => sql`${x}`), sql`, `)})` : undefined,
        or(...slots.map((s) => and(lt(bookings.startsAt, s.endsAt), gt(bookings.endsAt, s.startsAt)))),
      ),
    )
    .limit(20);
}
// One writer per room at a time, so two people can't take the same slot in a race.
const lockRoom = (tx: typeof db, spaceId: string) => tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${spaceId}, 42))`);

async function names(ids: (string | null)[]) {
  const want = [...new Set(ids.filter((x): x is string => !!x))];
  // auth.user isn't tenant data (Better Auth); read just the names of the bookers on this page.
  return want.length ? new Map((await ownerDb.select({ id: user.id, name: user.name }).from(user).where(inArray(user.id, want))).map((u) => [u.id, u.name])) : new Map<string, string>();
}

export const buildingsRoomsRoutes = new Elysia()
  // ---------------------------------------------------------------- computers
  .get("/api/orgs/:org/buildings/computers", async ({ request, set, params }) => {
    const ctx = await access(request, set, params.org);
    if ("error" in ctx) return ctx;
    const rows = await db
      .select({ c: computers, n: sql<number>`(select count(*)::int from ${software} where ${software.computerId} = ${computers.id})` })
      .from(computers)
      .where(eq(computers.organizationId, ctx.a.orgId))
      .orderBy(asc(computers.name));
    return rows.map(({ c, n }) => ({
      id: c.id,
      spaceId: c.spaceId,
      name: c.name,
      hostname: c.hostname,
      os: c.os,
      notes: c.notes,
      agent: !!c.tokenHash,
      seenAt: c.seenAt,
      inUseSince: c.inUseSince,
      software: n,
      ...pcStatus(c),
    }));
  })
  .get(
    "/api/orgs/:org/buildings/computers/:id",
    async ({ request, set, params }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      const [c] = await db.select().from(computers).where(and(eq(computers.organizationId, ctx.a.orgId), eq(computers.id, params.id)));
      if (!c) return deny(set, 404, "computer not found");
      const sw = await db.select({ name: software.name, version: software.version, publisher: software.publisher, source: software.source }).from(software).where(eq(software.computerId, c.id)).orderBy(asc(software.name));
      return { id: c.id, spaceId: c.spaceId, name: c.name, hostname: c.hostname, os: c.os, notes: c.notes, agent: !!c.tokenHash, seenAt: c.seenAt, ...pcStatus(c), software: sw, canEdit: await canAdmin(ctx, c.spaceId) };
    },
    { params },
  )
  .post(
    "/api/orgs/:org/buildings/computers",
    async ({ request, set, params, body }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      const room = await roomOf(ctx.a.orgId, body.spaceId);
      if (!room) return deny(set, 404, "space not found (a room, zone or area)");
      if (!(await canAdmin(ctx, room.id))) return deny(set, 403, "only the building's managers can add computers");
      const [row] = await db
        .insert(computers)
        .values({ organizationId: ctx.a.orgId, spaceId: room.id, name: body.name.trim(), hostname: body.hostname?.trim() || null, os: body.os?.trim() || null, notes: body.notes?.trim() || null })
        .returning({ id: computers.id });
      set.status = 201;
      return { id: row!.id };
    },
    {
      body: t.Object({ spaceId: id, name: t.String({ minLength: 1, maxLength: 80 }), hostname: t.Optional(t.Union([t.String({ maxLength: 120 }), t.Null()])), os: t.Optional(t.Union([t.String({ maxLength: 120 }), t.Null()])), notes: t.Optional(t.Union([t.String({ maxLength: 2000 }), t.Null()])) }),
    },
  )
  .patch(
    "/api/orgs/:org/buildings/computers/:id",
    async ({ request, set, params, body }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      const [c] = await db.select({ spaceId: computers.spaceId }).from(computers).where(and(eq(computers.organizationId, ctx.a.orgId), eq(computers.id, params.id)));
      if (!c) return deny(set, 404, "computer not found");
      if (!(await canAdmin(ctx, c.spaceId))) return deny(set, 403, "only the building's managers can edit computers");
      if (body.spaceId && body.spaceId !== c.spaceId) {
        const room = await roomOf(ctx.a.orgId, body.spaceId);
        if (!room) return deny(set, 404, "space not found (a room, zone or area)");
        if (!(await canAdmin(ctx, room.id))) return deny(set, 403, "you don't manage that room");
      }
      const up: Partial<typeof computers.$inferInsert> = { updatedAt: new Date() };
      if (body.name !== undefined) up.name = body.name.trim();
      if (body.spaceId !== undefined) up.spaceId = body.spaceId;
      for (const k of ["hostname", "os", "notes"] as const) if (body[k] !== undefined) up[k] = body[k]?.trim() || null;
      await db.update(computers).set(up).where(eq(computers.id, params.id));
      return { ok: true };
    },
    {
      params,
      body: t.Partial(t.Object({ spaceId: id, name: t.String({ minLength: 1, maxLength: 80 }), hostname: t.Union([t.String({ maxLength: 120 }), t.Null()]), os: t.Union([t.String({ maxLength: 120 }), t.Null()]), notes: t.Union([t.String({ maxLength: 2000 }), t.Null()]) })),
    },
  )
  .delete(
    "/api/orgs/:org/buildings/computers/:id",
    async ({ request, set, params }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      const [c] = await db.select({ spaceId: computers.spaceId }).from(computers).where(and(eq(computers.organizationId, ctx.a.orgId), eq(computers.id, params.id)));
      if (!c) return deny(set, 404, "computer not found");
      if (!(await canAdmin(ctx, c.spaceId))) return deny(set, 403, "only the building's managers can remove computers");
      await db.delete(computers).where(eq(computers.id, params.id));
      return { ok: true };
    },
    { params },
  )
  // The software typed by hand (agent-reported rows stay; the agent owns those). copyTo: give the
  // same list to other PCs (a lab installed from one image).
  .put(
    "/api/orgs/:org/buildings/computers/:id/software",
    async ({ request, set, params, body }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      const ids = [...new Set([params.id, ...(body.copyTo ?? [])])];
      const rows = await db.select({ id: computers.id, spaceId: computers.spaceId }).from(computers).where(and(eq(computers.organizationId, ctx.a.orgId), inArray(computers.id, ids)));
      if (rows.length !== ids.length) return deny(set, 404, "computer not found");
      for (const r of rows) if (!(await canAdmin(ctx, r.spaceId))) return deny(set, 403, "only the building's managers can change software");
      const items = dedupe(body.items);
      await db.transaction(async (tx) => {
        await tx.delete(software).where(and(inArray(software.computerId, ids), eq(software.source, "manual")));
        if (!items.length) return;
        for (const cid of ids)
          await tx
            .insert(software)
            .values(items.map((it) => ({ computerId: cid, organizationId: ctx.a.orgId, name: it.name, version: it.version?.trim() || null, publisher: it.publisher?.trim() || null, source: "manual" as const })))
            .onConflictDoNothing(); // the agent already reports it
      });
      return { ok: true, computers: ids.length, items: items.length };
    },
    { params, body: t.Object({ items: t.Array(swItem, { maxItems: 1000 }), copyTo: t.Optional(t.Array(id, { maxItems: 300 })) }) },
  )
  .post(
    "/api/orgs/:org/buildings/computers/:id/token",
    async ({ request, set, params }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      const [c] = await db.select({ spaceId: computers.spaceId }).from(computers).where(and(eq(computers.organizationId, ctx.a.orgId), eq(computers.id, params.id)));
      if (!c) return deny(set, 404, "computer not found");
      if (!(await canAdmin(ctx, c.spaceId))) return deny(set, 403, "only the building's managers can issue agent tokens");
      const { token, hash } = newPcToken(params.id);
      await db.update(computers).set({ tokenHash: hash, updatedAt: new Date() }).where(eq(computers.id, params.id));
      return { token };
    },
    { params },
  )
  .delete(
    "/api/orgs/:org/buildings/computers/:id/token",
    async ({ request, set, params }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      const [c] = await db.select({ spaceId: computers.spaceId }).from(computers).where(and(eq(computers.organizationId, ctx.a.orgId), eq(computers.id, params.id)));
      if (!c) return deny(set, 404, "computer not found");
      if (!(await canAdmin(ctx, c.spaceId))) return deny(set, 403, "only the building's managers can revoke agent tokens");
      await db.update(computers).set({ tokenHash: null, inUse: null, inUseSince: null, updatedAt: new Date() }).where(eq(computers.id, params.id));
      return { ok: true };
    },
    { params },
  )
  // ---------------------------------------------------------------- the PC agent
  .post(
    "/api/buildings/agent/report",
    async ({ request, set, body }) => {
      const tok = parsePcToken((request.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, ""));
      if (!tok) return deny(set, 401, "agent token required");
      // Cross-org on purpose: the token names the computer before any org is known; the org it
      // belongs to is bound right after the secret checks out.
      const [c] = await ownerDb.select({ id: computers.id, org: computers.organizationId, hash: computers.tokenHash, inUse: computers.inUse }).from(computers).where(eq(computers.id, tok.computerId));
      if (!c?.hash || c.hash.length !== tok.secretHash.length || !timingSafeEqual(Buffer.from(c.hash), Buffer.from(tok.secretHash))) return deny(set, 401, "invalid agent token");
      await bindTenant(c.org);
      const now = new Date();
      await db.transaction(async (tx) => {
        await tx
          .update(computers)
          .set({
            seenAt: now,
            inUse: body.inUse,
            ...(c.inUse !== body.inUse ? { inUseSince: now } : {}),
            ...(body.hostname ? { hostname: body.hostname.slice(0, 120) } : {}),
            ...(body.os ? { os: body.os.slice(0, 120) } : {}),
          })
          .where(eq(computers.id, c.id));
        if (body.software) {
          const items = dedupe(body.software);
          await tx.delete(software).where(and(eq(software.computerId, c.id), eq(software.source, "agent")));
          for (let i = 0; i < items.length; i += 500)
            await tx
              .insert(software)
              .values(items.slice(i, i + 500).map((it) => ({ computerId: c.id, organizationId: c.org, name: it.name, version: it.version?.slice(0, 80) || null, publisher: it.publisher?.slice(0, 120) || null, source: "agent" as const })))
              .onConflictDoUpdate({ target: [software.computerId, software.name], set: { version: sql`excluded.version`, publisher: sql`excluded.publisher`, source: sql`excluded.source` } });
        }
      });
      return { ok: true, next: 300 };
    },
    {
      body: t.Object({
        inUse: t.Boolean(),
        hostname: t.Optional(t.String({ maxLength: 255 })),
        os: t.Optional(t.String({ maxLength: 255 })),
        software: t.Optional(t.Array(t.Object({ name: t.String({ minLength: 1, maxLength: 400 }), version: t.Optional(t.Union([t.String({ maxLength: 200 }), t.Null()])), publisher: t.Optional(t.Union([t.String({ maxLength: 300 }), t.Null()])) }), { maxItems: 3000 })),
      }),
    },
  )
  // ---------------------------------------------------------------- software search
  .get(
    "/api/orgs/:org/buildings/software",
    async ({ request, set, params, query }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      const q = query.q.trim();
      if (q.length < 2) return { results: [] };
      const all = await db.select({ name: software.name, n: sql<number>`count(*)::int` }).from(software).where(eq(software.organizationId, ctx.a.orgId)).groupBy(software.name);
      const hits = rank(q, all, 12);
      if (!hits.length) return { results: [] };
      const rows = await db
        .select({ name: software.name, version: software.version, c: computers })
        .from(software)
        .innerJoin(computers, eq(computers.id, software.computerId))
        .where(and(eq(software.organizationId, ctx.a.orgId), inArray(software.name, hits.map((h) => h.name))));
      const roomIds = [...new Set(rows.map((r) => r.c.spaceId))];
      const now = new Date();
      const busy = roomIds.length
        ? await db
            .select({ spaceId: bookings.spaceId, title: bookings.title, endsAt: bookings.endsAt })
            .from(bookings)
            .where(and(inArray(bookings.spaceId, roomIds), eq(bookings.status, "confirmed"), lt(bookings.startsAt, now), gt(bookings.endsAt, now)))
        : [];
      return {
        results: hits.map((h) => {
          const mine = rows.filter((r) => r.name === h.name);
          const rooms = [...new Set(mine.map((r) => r.c.spaceId))].map((spaceId) => {
            const pcs = mine.filter((r) => r.c.spaceId === spaceId).map((r) => ({ id: r.c.id, name: r.c.name, version: r.version, ...pcStatus(r.c) }));
            const b = busy.find((x) => x.spaceId === spaceId);
            return { spaceId, computers: pcs.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true })), booking: b ? { title: b.title, endsAt: b.endsAt } : null };
          });
          return { name: h.name, score: h.score, versions: [...new Set(mine.map((r) => r.version).filter((v): v is string => !!v))].sort(), pcs: mine.length, rooms };
        }),
      };
    },
    { query: t.Object({ q: t.String({ maxLength: 80 }) }) },
  )
  // ---------------------------------------------------------------- bookings
  .get(
    "/api/orgs/:org/buildings/bookings",
    async ({ request, set, params, query }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      const from = new Date(query.from),
        to = new Date(query.to);
      if (!(from < to) || to.getTime() - from.getTime() > 62 * 86_400_000) return deny(set, 400, "from < to, at most 62 days");
      const rows = await db
        .select()
        .from(bookings)
        .where(
          and(
            eq(bookings.organizationId, ctx.a.orgId),
            lt(bookings.startsAt, to),
            gt(bookings.endsAt, from),
            query.space ? eq(bookings.spaceId, query.space) : undefined,
            query.mine ? eq(bookings.bookedBy, ctx.a.userId) : undefined,
            query.pending ? eq(bookings.status, "pending") : inArray(bookings.status, ["confirmed", "pending"]),
          ),
        )
        .orderBy(asc(bookings.startsAt))
        .limit(2000);
      const who = await names(rows.map((r) => r.bookedBy));
      const out = [];
      for (const r of rows) {
        const mgr = await canBook(ctx, r.spaceId);
        const mine = r.bookedBy === ctx.a.userId;
        out.push({
          id: r.id,
          spaceId: r.spaceId,
          title: r.title,
          notes: mgr || mine ? r.notes : null,
          startsAt: r.startsAt,
          endsAt: r.endsAt,
          status: r.status,
          seriesId: r.seriesId,
          mine,
          // Who booked: to the room's managers and the author only.
          by: mgr || mine ? (r.bookedBy ? (who.get(r.bookedBy) ?? null) : null) : null,
          canCancel: mgr || mine,
          canDecide: mgr && r.status === "pending",
        });
      }
      return out;
    },
    { query: t.Object({ from: t.String(), to: t.String(), space: t.Optional(id), mine: t.Optional(t.BooleanString()), pending: t.Optional(t.BooleanString()) }) },
  )
  .post(
    "/api/orgs/:org/buildings/bookings",
    async ({ request, set, params, body }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      const room = await roomOf(ctx.a.orgId, body.spaceId);
      if (!room) return deny(set, 404, "space not found (a room, zone or area)");
      const mgr = await canBook(ctx, room.id);
      const mode = room.booking ?? "off";
      if (!mgr && mode === "off") return deny(set, 403, "this room is booked by its managers only");
      const startsAt = new Date(body.startsAt),
        endsAt = new Date(body.endsAt);
      if (!(startsAt < endsAt)) return deny(set, 400, "the end must be after the start");
      const hours = (endsAt.getTime() - startsAt.getTime()) / 3_600_000;
      const repeat = body.repeatWeeks ?? 0;
      if (!mgr) {
        if (repeat > 0) return deny(set, 403, "weekly bookings are made by the room's managers");
        if (startsAt.getTime() < Date.now() - 5 * 60_000) return deny(set, 400, "that time has passed");
        if (startsAt.getTime() > Date.now() + MEMBER_MAX_AHEAD_DAYS * 86_400_000) return deny(set, 400, `at most ${MEMBER_MAX_AHEAD_DAYS} days ahead`);
        if (hours > MEMBER_MAX_HOURS) return deny(set, 400, `at most ${MEMBER_MAX_HOURS} hours`);
        const [{ n } = { n: 0 }] = await db
          .select({ n: sql<number>`count(*)::int` })
          .from(bookings)
          .where(and(eq(bookings.organizationId, ctx.a.orgId), eq(bookings.bookedBy, ctx.a.userId), gt(bookings.endsAt, new Date()), inArray(bookings.status, ["confirmed", "pending"])));
        if (n >= MEMBER_MAX_ACTIVE) return deny(set, 429, `you already have ${MEMBER_MAX_ACTIVE} upcoming bookings`);
      } else if (hours > 24) return deny(set, 400, "at most 24 hours per booking");
      const slots: Slot[] = Array.from({ length: repeat + 1 }, (_, i) => ({ startsAt: new Date(startsAt.getTime() + i * 7 * 86_400_000), endsAt: new Date(endsAt.getTime() + i * 7 * 86_400_000) }));
      const status = mgr || mode === "open" ? ("confirmed" as const) : ("pending" as const);
      const seriesId = repeat > 0 ? Bun.randomUUIDv7() : null;
      const result = await db.transaction(async (tx) => {
        await lockRoom(tx as unknown as typeof db, room.id);
        const clash = await conflicts(tx as unknown as typeof db, room.id, slots);
        if (clash.length) return { clash };
        const rows = await tx
          .insert(bookings)
          .values(slots.map((s) => ({ organizationId: ctx.a.orgId, spaceId: room.id, title: body.title.trim(), notes: body.notes?.trim() || null, startsAt: s.startsAt, endsAt: s.endsAt, status, seriesId, bookedBy: ctx.a.userId, decidedBy: status === "confirmed" && mgr ? ctx.a.userId : null })))
          .returning({ id: bookings.id });
        return { ids: rows.map((r) => r.id) };
      });
      if ("clash" in result) {
        set.status = 409;
        return { error: "the room is already booked then", conflicts: result.clash };
      }
      set.status = 201;
      return { ids: result.ids, status };
    },
    {
      body: t.Object({
        spaceId: id,
        title: t.String({ minLength: 1, maxLength: 120 }),
        notes: t.Optional(t.Union([t.String({ maxLength: 2000 }), t.Null()])),
        startsAt: t.String({ format: "date-time" }),
        endsAt: t.String({ format: "date-time" }),
        repeatWeeks: t.Optional(t.Integer({ minimum: 0, maximum: MAX_REPEAT_WEEKS })),
      }),
    },
  )
  .patch(
    "/api/orgs/:org/buildings/bookings/:id",
    async ({ request, set, params, body, query }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      const [b] = await db.select().from(bookings).where(and(eq(bookings.organizationId, ctx.a.orgId), eq(bookings.id, params.id)));
      if (!b) return deny(set, 404, "booking not found");
      const mgr = await canBook(ctx, b.spaceId);
      const mine = b.bookedBy === ctx.a.userId;
      // The booking, or with ?series=1 it and the rest of its weekly repeats still to come.
      const targets = query.series && b.seriesId ? await db.select().from(bookings).where(and(eq(bookings.seriesId, b.seriesId), gt(bookings.endsAt, new Date()), inArray(bookings.status, ["confirmed", "pending"]))) : [b];
      if (body.status) {
        if (!mgr) return deny(set, 403, "only the room's managers approve bookings");
        const pending = targets.filter((x) => x.status === "pending");
        if (!pending.length) return deny(set, 409, "nothing waiting for approval");
        if (body.status === "rejected") {
          await db.update(bookings).set({ status: "rejected", decidedBy: ctx.a.userId }).where(inArray(bookings.id, pending.map((x) => x.id)));
          return { ok: true };
        }
        const result = await db.transaction(async (tx) => {
          await lockRoom(tx as unknown as typeof db, b.spaceId);
          const clash = await conflicts(tx as unknown as typeof db, b.spaceId, pending, pending.map((x) => x.id));
          if (clash.length) return { clash };
          await tx.update(bookings).set({ status: "confirmed", decidedBy: ctx.a.userId }).where(inArray(bookings.id, pending.map((x) => x.id)));
          return { ok: true as const };
        });
        if ("clash" in result) {
          set.status = 409;
          return { error: "it overlaps a confirmed booking", conflicts: result.clash };
        }
        return result;
      }
      if (!mgr && !mine) return deny(set, 403, "only its author or the room's managers can change it");
      const up: Partial<typeof bookings.$inferInsert> = {};
      if (body.title !== undefined) up.title = body.title.trim();
      if (body.notes !== undefined) up.notes = body.notes?.trim() || null;
      if (Object.keys(up).length) await db.update(bookings).set(up).where(inArray(bookings.id, targets.map((x) => x.id)));
      return { ok: true };
    },
    {
      params,
      query: t.Object({ series: t.Optional(t.BooleanString()) }),
      body: t.Object({ status: t.Optional(oneOf(["confirmed", "rejected"])), title: t.Optional(t.String({ minLength: 1, maxLength: 120 })), notes: t.Optional(t.Union([t.String({ maxLength: 2000 }), t.Null()])) }),
    },
  )
  .delete(
    "/api/orgs/:org/buildings/bookings/:id",
    async ({ request, set, params, query }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      const [b] = await db.select().from(bookings).where(and(eq(bookings.organizationId, ctx.a.orgId), eq(bookings.id, params.id)));
      if (!b) return deny(set, 404, "booking not found");
      if (!(b.bookedBy === ctx.a.userId) && !(await canBook(ctx, b.spaceId))) return deny(set, 403, "only its author or the room's managers can cancel it");
      const where = query.series && b.seriesId ? and(eq(bookings.seriesId, b.seriesId), gt(bookings.endsAt, new Date()), ne(bookings.status, "cancelled")) : eq(bookings.id, b.id);
      await db.update(bookings).set({ status: "cancelled", decidedBy: ctx.a.userId }).where(where);
      return { ok: true };
    },
    { params, query: t.Object({ series: t.Optional(t.BooleanString()) }) },
  )
  // ---------------------------------------------------------------- who runs the app
  .get("/api/orgs/:org/buildings/access", async ({ request, set, params }) => {
    const ctx = await access(request, set, params.org);
    if ("error" in ctx) return ctx;
    if (!ctx.orgAdmin) return deny(set, 403, "org owners/admins only");
    const [inst] = await db.select({ config: orgApps.config }).from(orgApps).where(and(eq(orgApps.organizationId, ctx.a.orgId), eq(orgApps.appSlug, "buildings")));
    // Manager teams = the teams' grants on the app (D43), one row per building.
    const rows = (await teamGrants(ctx.a.orgId, "buildings")).flatMap((g) => grantToMgr(g).map((m) => ({ teamId: g.teamId, ...m })));
    return { audience: (inst?.config as { audience?: string } | undefined)?.audience === "org" ? "org" : "teams", managers: rows };
  })
  .put(
    "/api/orgs/:org/buildings/access",
    async ({ request, set, params, body }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      if (!ctx.orgAdmin) return deny(set, 403, "org owners/admins only");
      const teamIds = [...new Set(body.managers.map((m) => m.teamId))];
      const scopeIds = [...new Set(body.managers.map((m) => m.scopeId).filter((x): x is string => !!x))];
      const [teams, scopes] = await Promise.all([
        teamIds.length ? ownerDb.select({ id: projects.id }).from(projects).where(and(eq(projects.organizationId, ctx.a.orgId), inArray(projects.id, teamIds))) : [],
        scopeIds.length ? db.select({ id: assets.id }).from(assets).where(and(eq(assets.organization_id, ctx.a.orgId), inArray(assets.id, scopeIds), eq(assets.category, "place"))) : [],
      ]);
      if (teams.length !== teamIds.length) return deny(set, 400, "unknown team");
      if (scopes.length !== scopeIds.length) return deny(set, 400, "unknown place");
      const seen = new Set<string>();
      const rows = body.managers.filter((m) => {
        const k = `${m.teamId}:${m.scopeId ?? ""}`;
        return !seen.has(k) && seen.add(k);
      });
      await db.transaction(async (tx) => {
        const [inst] = await tx.select({ config: orgApps.config }).from(orgApps).where(and(eq(orgApps.organizationId, ctx.a.orgId), eq(orgApps.appSlug, "buildings")));
        if (inst) {
          const config = { ...(inst.config ?? {}) };
          if (body.audience === "org") config.audience = "org";
          else delete config.audience;
          await tx.update(orgApps).set({ config }).where(and(eq(orgApps.organizationId, ctx.a.orgId), eq(orgApps.appSlug, "buildings")));
        }
        // Each team's grant on the app (D43): its best role, scoped to the whole org if any row is,
        // else to its buildings. Teams no longer listed keep the app as viewers.
        const orgTeams = (await ownerDb.select({ id: projects.id }).from(projects).where(eq(projects.organizationId, ctx.a.orgId))).map((r) => r.id);
        if (orgTeams.length) await tx.update(teamApps).set({ role: "viewer", scope: { kind: "org" } }).where(and(eq(teamApps.appSlug, "buildings"), inArray(teamApps.teamId, orgTeams), inArray(teamApps.role, ["operator", "manager"])));
        if (!inst) return;
        for (const teamId of teamIds) {
          const mine = rows.filter((m) => m.teamId === teamId);
          const role = grantRole(mine.some((m) => m.role === "admin") ? "admin" : "bookings");
          const scope: GrantScope = mine.some((m) => !m.scopeId) ? { kind: "org" } : { kind: "assets", ids: mine.map((m) => m.scopeId!) };
          await tx.insert(teamApps).values({ teamId, appSlug: "buildings", role, scope }).onConflictDoUpdate({ target: [teamApps.teamId, teamApps.appSlug], set: { role, scope } });
        }
      });
      return { ok: true };
    },
    {
      body: t.Object({
        audience: oneOf(["teams", "org"]),
        managers: t.Array(t.Object({ teamId: id, role: oneOf([...MANAGER_ROLES]), scopeId: t.Optional(t.Union([id, t.Null()])) }), { maxItems: 100 }),
      }),
    },
  );
