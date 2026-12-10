// Facilities API (DECISIONS.md D44) -- service requests and their work orders; the state machine is
// src/facilities/workflow.ts.
//
//   GET    /api/orgs/:org/facilities                       overview: me, settings, counts, KPIs, technicians
//   GET    /api/orgs/:org/facilities/requests              ?status=open|all|<status>&mine=1&q&category&priority (max 500)
//   GET    /api/orgs/:org/facilities/requests/:id          the request + work orders + history + photos
//   POST   /api/orgs/:org/facilities/requests              report { title, description?, category, priority?, lat?, lng?, assetId?, locationText? }
//   PATCH  /api/orgs/:org/facilities/requests/:id          triage/edit (facilities team; the requester while it's new)
//   POST   /api/orgs/:org/facilities/requests/:id/actions  { action: comment|cancel|duplicate|resolve|close|confirm|reopen, note?, duplicateOf?, rating?, feedback? }
//   POST   /api/orgs/:org/facilities/requests/:id/work-orders   { title?, instructions?, assigneeId?, dueAt?, scheduledFor?, priority? }
//   GET    /api/orgs/:org/facilities/work-orders           ?mine=1&status=active|all|<status>  (technicians + team)
//   PATCH  /api/orgs/:org/facilities/work-orders/:id       { title?, instructions?, assigneeId?, dueAt?, scheduledFor?, priority? }  (team)
//   POST   /api/orgs/:org/facilities/work-orders/:id/actions    { action: claim|start|hold|resume|complete|cancel, note?, resolution?, cause?, laborMinutes?, parts? }
//   POST   /api/orgs/:org/facilities/requests/:id/photos   raw image body ?stage=report|before|after&workOrder=
//   GET    /api/orgs/:org/facilities/photos/:id            the image
//   DELETE /api/orgs/:org/facilities/photos/:id
//   PUT    /api/orgs/:org/facilities/settings              { resolvedVisibleHours?, sla?, requestPrefix?, workOrderPrefix? }  (team)
//   GET    /api/orgs/:org/facilities/map                   pins for the sensor map: red/yellow/green (workflow.ts pinColor)
//   GET    /api/orgs/:org/facilities/assets                registry assets to pick a place from
//
// Who (D43 grants on "facilities", APP_FEATURES): every app user (the app is meant to be opened to
// every member: Administration > Apps > "Every member") reports, follows and comments on requests --
// all of them, so the same leak isn't reported ten times; requester names are shown only to the
// facilities team and technicians. Operators are technicians: they see the work-order queue, take,
// start, hold and complete work orders. Managers are the facilities team: triage, dispatch, resolve,
// close, settings. Org owners/admins are both.
import { Elysia, t } from "elysia";
import { createHash } from "node:crypto";
import { and, asc, desc, eq, gte, ilike, inArray, isNotNull, lt, ne, or, sql, type SQL } from "drizzle-orm";
import { roleRank, type AppRole } from "@zc8/types";
import { db, ownerDb } from "../db/client";
import { member, teamMember, user } from "../db/auth/schema";
import { assets } from "../db/schema";
import { notifications } from "../db/alerts/schema";
import { events, photos, requests, settings, workOrders, PHOTO_STAGES, type PhotoStage, type Request, type SlaHours, type WorkOrder } from "../db/facilities/schema";
import { isDenied, resolveAccess } from "../access/guard";
import { appView, isDeniedView, teamGrants, type AppView } from "../access/app-view";
import {
  CATEGORIES,
  DEFAULT_SLA,
  MAX_RESOLVED_VISIBLE_HOURS,
  OPEN_REQUEST,
  PRIORITIES,
  REQUEST_ACTIONS,
  REQUEST_STATUSES,
  WORK_ORDER_ACTIONS,
  WORK_ORDER_STATUSES,
  formatCode,
  isOpenRequest,
  pinColor,
  requestAction,
  rollup,
  slaTargets,
  workOrderAction,
  type Category,
  type Priority,
  type RequestStatus,
  type WorkOrderStatus,
} from "../facilities/workflow";
import { sniffImage } from "./site";

type Set = { status?: number | string };
type Ctx = { v: AppView; userId: string; manager: boolean; technician: boolean };

async function access(request: Request_, set: Set, org: string, team?: string): Promise<Ctx | { error: string }> {
  const a = await resolveAccess(request, ["facilities"], { orgParam: "org" }, { org });
  if (isDenied(a)) {
    set.status = a.status;
    return { error: a.error };
  }
  const v = await appView(a, "facilities", team);
  if (isDeniedView(v)) {
    set.status = v.status;
    return { error: v.error };
  }
  if (!v.userId) {
    set.status = 400;
    return { error: "facilities requests are per user" };
  }
  return { v, userId: v.userId, manager: v.can("manage"), technician: v.can("work") };
}
type Request_ = globalThis.Request;

const deny = (set: Set, status: number, error: string) => {
  set.status = status;
  return { error };
};

// ------------------------------------------------------------------ settings & numbering
type Settings = { requestPrefix: string; workOrderPrefix: string; resolvedVisibleHours: number; sla: SlaHours };
async function loadSettings(orgId: string): Promise<Settings> {
  const [s] = await db.select().from(settings).where(eq(settings.organizationId, orgId));
  return { requestPrefix: s?.requestPrefix ?? "SR-", workOrderPrefix: s?.workOrderPrefix ?? "WO-", resolvedVisibleHours: s?.resolvedVisibleHours ?? 72, sla: { ...DEFAULT_SLA, ...(s?.sla ?? {}) } };
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
async function nextCode(tx: Tx, orgId: string, kind: "request" | "workOrder"): Promise<string> {
  await tx.insert(settings).values({ organizationId: orgId }).onConflictDoNothing();
  const [row] =
    kind === "request"
      ? await tx.update(settings).set({ nextRequest: sql`${settings.nextRequest} + 1` }).where(eq(settings.organizationId, orgId)).returning({ n: sql<number>`${settings.nextRequest} - 1`, prefix: settings.requestPrefix })
      : await tx.update(settings).set({ nextWorkOrder: sql`${settings.nextWorkOrder} + 1` }).where(eq(settings.organizationId, orgId)).returning({ n: sql<number>`${settings.nextWorkOrder} - 1`, prefix: settings.workOrderPrefix });
  return formatCode(row!.prefix, Number(row!.n));
}

// ------------------------------------------------------------------ people
// The facilities team (managers) and the technicians (operators and up) of an org: members of the
// teams granted the app with that role, plus org owners/admins. auth tables: owner pool, filtered.
async function staff(orgId: string) {
  const grants = await teamGrants(orgId, "facilities");
  const teamIds = grants.map((g) => g.teamId);
  const roleOf = new Map(grants.map((g) => [g.teamId, g.role as AppRole]));
  const rows = teamIds.length ? await ownerDb.select({ userId: teamMember.userId, teamId: teamMember.teamId }).from(teamMember).where(inArray(teamMember.teamId, teamIds)) : [];
  const admins = await ownerDb.select({ userId: member.userId }).from(member).where(and(eq(member.organizationId, orgId), inArray(member.role, ["owner", "admin"])));
  const managers = new globalThis.Set(admins.map((r) => r.userId));
  const technicians = new globalThis.Set(admins.map((r) => r.userId));
  for (const r of rows) {
    const role = roleOf.get(r.teamId)!;
    if (roleRank(role) >= roleRank("operator")) technicians.add(r.userId);
    if (roleRank(role) >= roleRank("manager")) managers.add(r.userId);
  }
  // Leaving the org ends both.
  const current = new globalThis.Set((await ownerDb.select({ userId: member.userId }).from(member).where(eq(member.organizationId, orgId))).map((r) => r.userId));
  for (const id of [...managers]) if (!current.has(id)) managers.delete(id);
  for (const id of [...technicians]) if (!current.has(id)) technicians.delete(id);
  return { managers, technicians };
}

async function userNames(ids: (string | null | undefined)[]) {
  const want = [...new globalThis.Set(ids.filter((x): x is string => !!x))];
  if (!want.length) return new Map<string, string>();
  const rows = await ownerDb.select({ id: user.id, name: user.name, email: user.email }).from(user).where(inArray(user.id, want));
  return new Map(rows.map((r) => [r.id, r.name || r.email]));
}

// In-platform notifications (the header bell, alerts.notifications) -- never to the one acting.
async function notify(ctx: Ctx, to: Iterable<string | null | undefined>, n: { title: string; body?: string; requestId: string; severity?: "info" | "warning" | "critical" }) {
  const ids = [...new globalThis.Set([...to].filter((x): x is string => !!x && x !== ctx.userId))];
  if (!ids.length) return;
  await db
    .insert(notifications)
    .values(ids.map((userId) => ({ organizationId: ctx.v.orgId, userId, severity: n.severity ?? "info", title: n.title.slice(0, 200), body: (n.body ?? "").slice(0, 1000), link: `/${ctx.v.orgSlug}/facilities?request=${n.requestId}` })));
}

// ------------------------------------------------------------------ helpers
const isUnique = (err: unknown) => (err as { cause?: { errno?: string } })?.cause?.errno === "23505" || (err as { errno?: string })?.errno === "23505";

async function oneRequest(orgId: string, id: string) {
  const [r] = await db.select().from(requests).where(and(eq(requests.organizationId, orgId), eq(requests.id, id)));
  return r ?? null;
}
async function oneWorkOrder(orgId: string, id: string) {
  const [w] = await db.select().from(workOrders).where(and(eq(workOrders.organizationId, orgId), eq(workOrders.id, id)));
  return w ?? null;
}

// An asset's map point: its own coords, else the nearest ancestor's (a room inside a building).
async function assetPoint(orgId: string, assetId: string): Promise<{ lat: number; lng: number } | null | undefined> {
  let id: string | null = assetId;
  for (let i = 0; id && i < 8; i++) {
    const [a] = await db.select({ coords: assets.asset_coords, parent: assets.parent_asset_id }).from(assets).where(and(eq(assets.organization_id, orgId), eq(assets.id, id)));
    if (!a) return i === 0 ? undefined : null; // undefined = no such asset
    const c = a.coords as { latitude?: number; longitude?: number } | null;
    if (c && Number.isFinite(c.latitude) && Number.isFinite(c.longitude)) return { lat: c.latitude!, lng: c.longitude! };
    id = a.parent;
  }
  return null;
}

const validPoint = (lat: number | null | undefined, lng: number | null | undefined) => lat == null || lng == null || (Math.abs(lat) <= 90 && Math.abs(lng) <= 180);
const clean = (s: string | null | undefined, max: number) => (s == null ? null : s.trim().slice(0, max) || null);

function event(tx: Tx | typeof db, ctx: Ctx, requestId: string, e: { kind: string; from?: string | null; to?: string | null; note?: string | null; workOrderId?: string | null }) {
  return tx.insert(events).values({ organizationId: ctx.v.orgId, requestId, workOrderId: e.workOrderId ?? null, kind: e.kind, fromStatus: e.from ?? null, toStatus: e.to ?? null, note: e.note ?? null, userId: ctx.userId });
}

// Recompute the request from its work orders after one changed (workflow.ts rollup) and record it.
async function syncRequest(tx: Tx, ctx: Ctx, r: Request): Promise<RequestStatus> {
  const wos = await tx.select({ status: workOrders.status }).from(workOrders).where(eq(workOrders.requestId, r.id));
  const to = rollup(r.status, wos.map((w) => w.status));
  if (to !== r.status) {
    const now = new Date();
    await tx
      .update(requests)
      .set({ status: to, updatedAt: now, resolvedAt: to === "resolved" ? now : isOpenRequest(to) ? null : r.resolvedAt, respondedAt: r.respondedAt ?? now })
      .where(eq(requests.id, r.id));
    await event(tx, ctx, r.id, { kind: "status", from: r.status, to });
  }
  return to;
}

const H = 3_600_000;
function decorate(ctx: Ctx, rows: Request[], extra: { names: Map<string, string>; assetNames: Map<string, string>; woCounts: Map<string, number>; visibleHours: number }) {
  const now = Date.now();
  const staffView = ctx.manager || ctx.technician;
  return rows.map((r) => ({
    id: r.id,
    code: r.code,
    title: r.title,
    description: r.description,
    category: r.category,
    priority: r.priority,
    status: r.status,
    lat: r.lat,
    lng: r.lng,
    assetId: r.assetId,
    assetName: r.assetId ? (extra.assetNames.get(r.assetId) ?? null) : null,
    locationText: r.locationText,
    teamId: r.teamId,
    duplicateOf: r.duplicateOf,
    mine: r.requesterId === ctx.userId,
    requester: staffView || r.requesterId === ctx.userId ? (r.requesterId ? (extra.names.get(r.requesterId) ?? null) : null) : null,
    respondBy: r.respondBy,
    resolveBy: r.resolveBy,
    respondedAt: r.respondedAt,
    resolvedAt: r.resolvedAt,
    closedAt: r.closedAt,
    rating: r.rating,
    feedback: staffView || r.requesterId === ctx.userId ? r.feedback : null,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    workOrders: extra.woCounts.get(r.id) ?? 0,
    overdue: isOpenRequest(r.status) && !!r.resolveBy && r.resolveBy.getTime() < now,
    responseOverdue: !r.respondedAt && isOpenRequest(r.status) && !!r.respondBy && r.respondBy.getTime() < now,
    pin: pinColor(r, extra.visibleHours, now),
    canEdit: ctx.manager || (r.requesterId === ctx.userId && r.status === "new"),
  }));
}

async function decorateRows(ctx: Ctx, rows: Request[]) {
  const s = await loadSettings(ctx.v.orgId);
  const names = await userNames(rows.map((r) => r.requesterId));
  const astIds = [...new globalThis.Set(rows.map((r) => r.assetId).filter((x): x is string => !!x))];
  const asts = astIds.length ? await db.select({ id: assets.id, name: assets.asset_name }).from(assets).where(and(eq(assets.organization_id, ctx.v.orgId), inArray(assets.id, astIds))) : [];
  const ids = rows.map((r) => r.id);
  const counts = ids.length
    ? await db.select({ id: workOrders.requestId, n: sql<number>`count(*)::int` }).from(workOrders).where(and(inArray(workOrders.requestId, ids), ne(workOrders.status, "cancelled"))).groupBy(workOrders.requestId)
    : [];
  return decorate(ctx, rows, { names, assetNames: new Map(asts.map((a) => [a.id, a.name])), woCounts: new Map(counts.map((c) => [c.id, c.n])), visibleHours: s.resolvedVisibleHours });
}

const PHOTO_MAX = 8 * 1024 * 1024;
const PHOTO_TYPES = new globalThis.Set(["image/png", "image/jpeg", "image/webp"]);
const MAX_PHOTOS = 12;
async function readBody(request: Request_, max: number) {
  const len = Number(request.headers.get("content-length") ?? 0);
  if (len > max) return null;
  const buf = Buffer.from(await request.arrayBuffer());
  return buf.length && buf.length <= max ? buf : null;
}
const photoUrl = (org: string, id: string) => `/api/orgs/${org}/facilities/photos/${id}`;

const orgParam = t.Object({ org: t.String() });
const idParam = t.Object({ org: t.String(), id: t.String({ format: "uuid" }) });
const teamQ = t.Optional(t.String());
const nullableNum = t.Optional(t.Union([t.Number(), t.Null()]));
const nullableStr = (max: number) => t.Optional(t.Union([t.String({ maxLength: max }), t.Null()]));
const nullableUuid = t.Optional(t.Union([t.String({ format: "uuid" }), t.Null()]));
const nullableDate = t.Optional(t.Union([t.String({ format: "date-time" }), t.Null()]));
const priorityT = t.Union(PRIORITIES.map((p) => t.Literal(p)));
const categoryT = t.Union(CATEGORIES.map((c) => t.Literal(c)));
const slaT = t.Object({ respond: t.Number({ minimum: 0.25, maximum: 8760 }), resolve: t.Number({ minimum: 0.25, maximum: 8760 }) });

export const facilitiesRoutes = new Elysia()
  // ---------------------------------------------------------------- overview
  .get(
    "/api/orgs/:org/facilities",
    async ({ request, set, params, query }) => {
      const ctx = await access(request, set, params.org, query.team);
      if ("error" in ctx) return ctx;
      const orgId = ctx.v.orgId;
      const s = await loadSettings(orgId);
      const counts = Object.fromEntries(REQUEST_STATUSES.map((k) => [k, 0])) as Record<RequestStatus, number>;
      for (const r of await db.select({ status: requests.status, n: sql<number>`count(*)::int` }).from(requests).where(eq(requests.organizationId, orgId)).groupBy(requests.status)) counts[r.status] = r.n;
      const now = new Date();
      const [od] = await db
        .select({ n: sql<number>`count(*)::int` })
        .from(requests)
        .where(and(eq(requests.organizationId, orgId), inArray(requests.status, [...OPEN_REQUEST]), lt(requests.resolveBy, now)));
      // Last 30 days of resolved requests: time to resolve, SLA met, satisfaction.
      const since = new Date(now.getTime() - 30 * 24 * H);
      const done = await db
        .select({ created: requests.createdAt, resolved: requests.resolvedAt, by: requests.resolveBy, rating: requests.rating })
        .from(requests)
        .where(and(eq(requests.organizationId, orgId), isNotNull(requests.resolvedAt), gte(requests.resolvedAt, since)));
      const hours = done.map((d) => (d.resolved!.getTime() - d.created.getTime()) / H);
      const ratings = done.map((d) => d.rating).filter((x): x is number => x != null);
      const withSla = done.filter((d) => d.by);
      const [mine] = await db
        .select({ n: sql<number>`count(*)::int` })
        .from(workOrders)
        .where(and(eq(workOrders.organizationId, orgId), eq(workOrders.assigneeId, ctx.userId), inArray(workOrders.status, ["assigned", "in_progress", "on_hold"])));
      const [unassigned] = await db.select({ n: sql<number>`count(*)::int` }).from(workOrders).where(and(eq(workOrders.organizationId, orgId), eq(workOrders.status, "open")));
      let technicians: { id: string; name: string }[] = [];
      if (ctx.manager) {
        const st = await staff(orgId);
        const names = await userNames([...st.technicians]);
        technicians = [...st.technicians].map((id) => ({ id, name: names.get(id) ?? id.slice(0, 8) })).sort((a, b) => a.name.localeCompare(b.name));
      }
      return {
        me: { id: ctx.userId, manager: ctx.manager, technician: ctx.technician, orgAdmin: ctx.v.orgAdmin },
        team: ctx.v.team,
        settings: s,
        counts,
        kpis: {
          open: OPEN_REQUEST.reduce((n, k) => n + counts[k], 0),
          overdue: od?.n ?? 0,
          myWorkOrders: mine?.n ?? 0,
          unassigned: unassigned?.n ?? 0,
          resolved30d: done.length,
          avgResolveHours30d: hours.length ? hours.reduce((a, b) => a + b, 0) / hours.length : null,
          slaMet30d: withSla.length ? withSla.filter((d) => d.resolved! <= d.by!).length / withSla.length : null,
          avgRating30d: ratings.length ? ratings.reduce((a, b) => a + b, 0) / ratings.length : null,
        },
        technicians,
      };
    },
    { params: orgParam, query: t.Object({ team: teamQ }), detail: { summary: "Facilities overview", tags: ["facilities"] } },
  )
  // ---------------------------------------------------------------- requests
  .get(
    "/api/orgs/:org/facilities/requests",
    async ({ request, set, params, query }) => {
      const ctx = await access(request, set, params.org, query.team);
      if ("error" in ctx) return ctx;
      const where: (SQL | undefined)[] = [eq(requests.organizationId, ctx.v.orgId)];
      const st = query.status ?? "open";
      if (st === "open") where.push(inArray(requests.status, [...OPEN_REQUEST]));
      else if (st !== "all") {
        if (!(REQUEST_STATUSES as readonly string[]).includes(st)) return deny(set, 400, "unknown status");
        where.push(eq(requests.status, st as RequestStatus));
      }
      if (query.mine === "1") where.push(eq(requests.requesterId, ctx.userId));
      if (query.category) where.push(eq(requests.category, query.category as Category));
      if (query.priority) where.push(eq(requests.priority, query.priority as Priority));
      if (query.q?.trim()) {
        const like = `%${query.q.trim().replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
        where.push(or(ilike(requests.title, like), ilike(requests.code, like), ilike(requests.description, like), ilike(requests.locationText, like)));
      }
      const rows = await db
        .select()
        .from(requests)
        .where(and(...where))
        .orderBy(desc(requests.createdAt))
        .limit(500);
      return { requests: await decorateRows(ctx, rows) };
    },
    {
      params: orgParam,
      query: t.Object({ team: teamQ, status: t.Optional(t.String()), mine: t.Optional(t.String()), q: t.Optional(t.String({ maxLength: 200 })), category: t.Optional(categoryT), priority: t.Optional(priorityT) }),
      detail: { summary: "List service requests", tags: ["facilities"] },
    },
  )
  .get(
    "/api/orgs/:org/facilities/requests/:id",
    async ({ request, set, params, query }) => {
      const ctx = await access(request, set, params.org, query.team);
      if ("error" in ctx) return ctx;
      const r = await oneRequest(ctx.v.orgId, params.id);
      if (!r) return deny(set, 404, "not found");
      const [req] = await decorateRows(ctx, [r]);
      const wos = await db.select().from(workOrders).where(eq(workOrders.requestId, r.id)).orderBy(asc(workOrders.createdAt));
      const evs = await db.select().from(events).where(eq(events.requestId, r.id)).orderBy(asc(events.at));
      const ph = await db.select({ id: photos.id, stage: photos.stage, workOrderId: photos.workOrderId, createdBy: photos.createdBy, createdAt: photos.createdAt }).from(photos).where(eq(photos.requestId, r.id)).orderBy(asc(photos.createdAt));
      const staffView = ctx.manager || ctx.technician;
      const names = await userNames([...wos.map((w) => w.assigneeId), ...evs.map((e) => e.userId)]);
      // The requester's own name stays hidden from other members in the history too.
      const who = (id: string | null) => (!id ? null : !staffView && id === r.requesterId && id !== ctx.userId ? null : (names.get(id) ?? null));
      return {
        request: req,
        workOrders: wos.map((w) => ({ ...w, assignee: w.assigneeId ? (names.get(w.assigneeId) ?? null) : null, mine: w.assigneeId === ctx.userId, overdue: !!w.dueAt && w.dueAt.getTime() < Date.now() && !["done", "cancelled"].includes(w.status) })),
        events: evs.map((e) => ({ id: e.id, kind: e.kind, from: e.fromStatus, to: e.toStatus, note: e.note, workOrderId: e.workOrderId, by: who(e.userId), at: e.at })),
        photos: ph.map((p) => ({ id: p.id, stage: p.stage, workOrderId: p.workOrderId, url: photoUrl(ctx.v.orgSlug, p.id), canDelete: ctx.manager || p.createdBy === ctx.userId, createdAt: p.createdAt })),
      };
    },
    { params: idParam, query: t.Object({ team: teamQ }), detail: { summary: "One service request with its work orders and history", tags: ["facilities"] } },
  )
  .post(
    "/api/orgs/:org/facilities/requests",
    async ({ request, set, params, query, body }) => {
      const ctx = await access(request, set, params.org, query.team);
      if ("error" in ctx) return ctx;
      const title = body.title.trim();
      if (!title) return deny(set, 400, "say what's wrong");
      let { lat = null, lng = null } = body;
      if ((lat == null) !== (lng == null) || !validPoint(lat, lng)) return deny(set, 400, "lat and lng go together, in degrees");
      if (body.assetId) {
        const p = await assetPoint(ctx.v.orgId, body.assetId);
        if (p === undefined) return deny(set, 400, "unknown place");
        if (lat == null && p) ({ lat, lng } = p);
      }
      const locationText = clean(body.locationText, 300);
      if (lat == null && !body.assetId && !locationText) return deny(set, 400, "say where it is: a point on the map, a place or a description");
      const priority: Priority = body.priority ?? "medium";
      const s = await loadSettings(ctx.v.orgId);
      const created = new Date();
      const row = await db.transaction(async (tx) => {
        const code = await nextCode(tx, ctx.v.orgId, "request");
        const [r] = await tx
          .insert(requests)
          .values({
            organizationId: ctx.v.orgId,
            code,
            title: title.slice(0, 200),
            description: (body.description ?? "").trim().slice(0, 5000),
            category: body.category,
            priority,
            lat,
            lng,
            assetId: body.assetId ?? null,
            locationText,
            requesterId: ctx.userId,
            teamId: ctx.v.team?.id ?? null,
            ...slaTargets(created, priority, s.sla),
            createdAt: created,
            updatedAt: created,
          })
          .returning();
        await event(tx, ctx, r!.id, { kind: "created", to: "new" });
        return r!;
      });
      const st = await staff(ctx.v.orgId);
      await notify(ctx, st.managers, { title: `${row.code} · ${row.title}`, body: row.locationText ?? "", requestId: row.id, severity: row.priority === "urgent" ? "critical" : row.priority === "high" ? "warning" : "info" });
      return { id: row.id, code: row.code };
    },
    {
      params: orgParam,
      query: t.Object({ team: teamQ }),
      body: t.Object({
        title: t.String({ maxLength: 200 }),
        description: t.Optional(t.String({ maxLength: 5000 })),
        category: categoryT,
        priority: t.Optional(priorityT),
        lat: nullableNum,
        lng: nullableNum,
        assetId: nullableUuid,
        locationText: nullableStr(300),
      }),
      detail: { summary: "Report a problem (open a service request)", tags: ["facilities"] },
    },
  )
  .patch(
    "/api/orgs/:org/facilities/requests/:id",
    async ({ request, set, params, query, body }) => {
      const ctx = await access(request, set, params.org, query.team);
      if ("error" in ctx) return ctx;
      const r = await oneRequest(ctx.v.orgId, params.id);
      if (!r) return deny(set, 404, "not found");
      const requester = r.requesterId === ctx.userId;
      if (!ctx.manager && !(requester && r.status === "new")) return deny(set, 403, "only the facilities team edits a request once it's being handled");
      if (!isOpenRequest(r.status)) return deny(set, 409, "the request isn't open");
      if (!ctx.manager && (body.priority !== undefined || body.teamId !== undefined)) return deny(set, 403, "the facilities team sets the priority");
      const patch: Partial<typeof requests.$inferInsert> = { updatedAt: new Date() };
      if (body.title !== undefined) {
        if (!body.title.trim()) return deny(set, 400, "the title can't be empty");
        patch.title = body.title.trim().slice(0, 200);
      }
      if (body.description !== undefined) patch.description = body.description.trim().slice(0, 5000);
      if (body.category !== undefined) patch.category = body.category;
      if (body.locationText !== undefined) patch.locationText = clean(body.locationText, 300);
      if (body.lat !== undefined || body.lng !== undefined) {
        const lat = body.lat ?? null,
          lng = body.lng ?? null;
        if ((lat == null) !== (lng == null) || !validPoint(lat, lng)) return deny(set, 400, "lat and lng go together, in degrees");
        patch.lat = lat;
        patch.lng = lng;
      }
      if (body.assetId !== undefined) {
        if (body.assetId) {
          const p = await assetPoint(ctx.v.orgId, body.assetId);
          if (p === undefined) return deny(set, 400, "unknown place");
          if (p && (patch.lat ?? r.lat) == null) {
            patch.lat = p.lat;
            patch.lng = p.lng;
          }
        }
        patch.assetId = body.assetId;
      }
      if (body.teamId !== undefined) {
        if (body.teamId && !(await teamGrants(ctx.v.orgId, "facilities", [body.teamId])).length) return deny(set, 400, "that team has no access to Facilities");
        patch.teamId = body.teamId;
      }
      const notes: string[] = [];
      if (body.priority !== undefined && body.priority !== r.priority) {
        patch.priority = body.priority;
        Object.assign(patch, slaTargets(r.createdAt, body.priority, (await loadSettings(ctx.v.orgId)).sla));
        notes.push(`${r.priority} → ${body.priority}`);
      }
      if (body.category !== undefined && body.category !== r.category) notes.push(`${r.category} → ${body.category}`);
      // The facilities team looking at it and setting it straight is the first response.
      const triage = ctx.manager && !requester && !r.respondedAt;
      if (triage) patch.respondedAt = new Date();
      await db.transaction(async (tx) => {
        await tx.update(requests).set(patch).where(eq(requests.id, r.id));
        await event(tx, ctx, r.id, { kind: triage ? "triaged" : "edited", note: notes.join(" · ") || null });
        if (body.priority !== undefined && body.priority !== r.priority) await tx.update(workOrders).set({ priority: body.priority, updatedAt: new Date() }).where(and(eq(workOrders.requestId, r.id), inArray(workOrders.status, ["open", "assigned", "in_progress", "on_hold"])));
      });
      return { ok: true };
    },
    {
      params: idParam,
      query: t.Object({ team: teamQ }),
      body: t.Object({
        title: t.Optional(t.String({ maxLength: 200 })),
        description: t.Optional(t.String({ maxLength: 5000 })),
        category: t.Optional(categoryT),
        priority: t.Optional(priorityT),
        lat: nullableNum,
        lng: nullableNum,
        assetId: nullableUuid,
        locationText: nullableStr(300),
        teamId: nullableUuid,
      }),
      detail: { summary: "Triage / edit a service request", tags: ["facilities"] },
    },
  )
  .post(
    "/api/orgs/:org/facilities/requests/:id/actions",
    async ({ request, set, params, query, body }) => {
      const ctx = await access(request, set, params.org, query.team);
      if ("error" in ctx) return ctx;
      const r = await oneRequest(ctx.v.orgId, params.id);
      if (!r) return deny(set, 404, "not found");
      const wos = await db.select({ id: workOrders.id, status: workOrders.status }).from(workOrders).where(eq(workOrders.requestId, r.id));
      const live = wos.filter((w) => w.status !== "cancelled");
      const unfinished = live.filter((w) => w.status !== "done");
      const requester = r.requesterId === ctx.userId;
      const res = requestAction(
        { status: r.status, resolvedAt: r.resolvedAt, liveWorkOrders: live.length, unfinishedWorkOrders: unfinished.length },
        body.action,
        { requester, manager: ctx.manager },
        { note: body.note, duplicateOf: body.duplicateOf, rating: body.rating },
      );
      if ("error" in res) return deny(set, res.error.startsWith("only") ? 403 : body.action === "comment" ? 400 : 409, res.error);
      if (body.action === "duplicate") {
        if (body.duplicateOf === r.id) return deny(set, 400, "a request can't duplicate itself");
        const orig = await oneRequest(ctx.v.orgId, body.duplicateOf!);
        if (!orig) return deny(set, 400, "unknown request");
      }
      const note = clean(body.note, 5000);
      const now = new Date();
      await db.transaction(async (tx) => {
        const patch: Partial<typeof requests.$inferInsert> = { updatedAt: now };
        if (ctx.manager && !requester && !r.respondedAt) patch.respondedAt = now;
        if (res.to !== r.status) patch.status = res.to;
        switch (body.action) {
          case "cancel":
          case "duplicate":
            if (body.action === "duplicate") patch.duplicateOf = body.duplicateOf!;
            for (const w of unfinished) {
              await tx.update(workOrders).set({ status: "cancelled", updatedAt: now }).where(eq(workOrders.id, w.id));
              await event(tx, ctx, r.id, { kind: "wo_status", from: w.status, to: "cancelled", workOrderId: w.id });
            }
            break;
          case "resolve":
            patch.resolvedAt = now;
            break;
          case "close":
            patch.closedAt = now;
            break;
          case "confirm":
            patch.closedAt = now;
            patch.rating = body.rating ?? null;
            patch.feedback = clean(body.feedback, 2000);
            break;
          case "reopen":
            patch.resolvedAt = null;
            patch.closedAt = null;
            patch.rating = null;
            patch.feedback = null;
            break;
        }
        await tx.update(requests).set(patch).where(eq(requests.id, r.id));
        await event(tx, ctx, r.id, { kind: body.action, from: res.to !== r.status ? r.status : null, to: res.to !== r.status ? res.to : null, note: body.action === "duplicate" ? `${note ?? ""}`.trim() || null : note });
      });
      // Who hears about it: the requester when someone else acts; the team when the requester does.
      const title = `${r.code} · ${r.title}`;
      if (!requester) await notify(ctx, [r.requesterId], { title, body: `${body.action}${note ? `: ${note}` : ""}`, requestId: r.id });
      if (requester || body.action === "reopen") {
        const st = await staff(ctx.v.orgId);
        const assignees = (await db.select({ a: workOrders.assigneeId }).from(workOrders).where(eq(workOrders.requestId, r.id))).map((w) => w.a);
        await notify(ctx, body.action === "comment" ? [...st.managers, ...assignees] : st.managers, { title, body: `${body.action}${note ? `: ${note}` : ""}`, requestId: r.id, severity: body.action === "reopen" ? "warning" : "info" });
      }
      return { ok: true, status: res.to };
    },
    {
      params: idParam,
      query: t.Object({ team: teamQ }),
      body: t.Object({
        action: t.Union(REQUEST_ACTIONS.map((a) => t.Literal(a))),
        note: nullableStr(5000),
        duplicateOf: nullableUuid,
        rating: t.Optional(t.Union([t.Integer({ minimum: 1, maximum: 5 }), t.Null()])),
        feedback: nullableStr(2000),
      }),
      detail: { summary: "Act on a service request", tags: ["facilities"] },
    },
  )
  // ---------------------------------------------------------------- work orders
  .post(
    "/api/orgs/:org/facilities/requests/:id/work-orders",
    async ({ request, set, params, query, body }) => {
      const ctx = await access(request, set, params.org, query.team);
      if ("error" in ctx) return ctx;
      if (!ctx.manager) return deny(set, 403, "only the facilities team creates work orders");
      const r = await oneRequest(ctx.v.orgId, params.id);
      if (!r) return deny(set, 404, "not found");
      if (!isOpenRequest(r.status)) return deny(set, 409, "the request isn't open (reopen it first)");
      if (body.assigneeId && !(await staff(ctx.v.orgId)).technicians.has(body.assigneeId)) return deny(set, 400, "that person isn't a technician of Facilities");
      const now = new Date();
      const out = await db.transaction(async (tx) => {
        const code = await nextCode(tx, ctx.v.orgId, "workOrder");
        const [w] = await tx
          .insert(workOrders)
          .values({
            organizationId: ctx.v.orgId,
            requestId: r.id,
            code,
            title: (body.title?.trim() || r.title).slice(0, 200),
            instructions: (body.instructions ?? "").trim().slice(0, 5000),
            status: body.assigneeId ? "assigned" : "open",
            priority: body.priority ?? r.priority,
            assigneeId: body.assigneeId ?? null,
            dueAt: body.dueAt ? new Date(body.dueAt) : r.resolveBy,
            scheduledFor: body.scheduledFor ? new Date(body.scheduledFor) : null,
            createdBy: ctx.userId,
          })
          .returning();
        await event(tx, ctx, r.id, { kind: "wo_created", to: w!.status, workOrderId: w!.id, note: w!.code });
        const to = await syncRequest(tx, ctx, r);
        return { w: w!, to };
      });
      if (out.w.assigneeId) await notify(ctx, [out.w.assigneeId], { title: `${out.w.code} · ${out.w.title}`, body: r.locationText ?? r.code, requestId: r.id, severity: out.w.priority === "urgent" ? "critical" : "info" });
      if (out.to !== r.status) await notify(ctx, [r.requesterId], { title: `${r.code} · ${r.title}`, body: out.to, requestId: r.id });
      return { id: out.w.id, code: out.w.code };
    },
    {
      params: idParam,
      query: t.Object({ team: teamQ }),
      body: t.Object({ title: t.Optional(t.String({ maxLength: 200 })), instructions: t.Optional(t.String({ maxLength: 5000 })), assigneeId: nullableUuid, dueAt: nullableDate, scheduledFor: nullableDate, priority: t.Optional(priorityT) }),
      detail: { summary: "Create a work order for a request", tags: ["facilities"] },
    },
  )
  .get(
    "/api/orgs/:org/facilities/work-orders",
    async ({ request, set, params, query }) => {
      const ctx = await access(request, set, params.org, query.team);
      if ("error" in ctx) return ctx;
      if (!ctx.technician && !ctx.manager) return deny(set, 403, "work orders are for technicians and the facilities team");
      const where: (SQL | undefined)[] = [eq(workOrders.organizationId, ctx.v.orgId)];
      const st = query.status ?? "active";
      if (st === "active") where.push(inArray(workOrders.status, ["open", "assigned", "in_progress", "on_hold"]));
      else if (st !== "all") {
        if (!(WORK_ORDER_STATUSES as readonly string[]).includes(st)) return deny(set, 400, "unknown status");
        where.push(eq(workOrders.status, st as WorkOrderStatus));
      }
      if (query.mine === "1") where.push(eq(workOrders.assigneeId, ctx.userId));
      const rows = await db
        .select({ w: workOrders, r: { code: requests.code, title: requests.title, category: requests.category, lat: requests.lat, lng: requests.lng, assetId: requests.assetId, locationText: requests.locationText, status: requests.status } })
        .from(workOrders)
        .innerJoin(requests, eq(requests.id, workOrders.requestId))
        .where(and(...where))
        .orderBy(sql`case ${workOrders.priority} when 'urgent' then 0 when 'high' then 1 when 'medium' then 2 else 3 end`, asc(workOrders.dueAt), desc(workOrders.createdAt))
        .limit(500);
      const names = await userNames(rows.map((x) => x.w.assigneeId));
      const astIds = [...new globalThis.Set(rows.map((x) => x.r.assetId).filter((x): x is string => !!x))];
      const asts = astIds.length ? new Map((await db.select({ id: assets.id, name: assets.asset_name }).from(assets).where(and(eq(assets.organization_id, ctx.v.orgId), inArray(assets.id, astIds)))).map((a) => [a.id, a.name])) : new Map<string, string>();
      const now = Date.now();
      return {
        workOrders: rows.map(({ w, r }) => ({
          ...w,
          assignee: w.assigneeId ? (names.get(w.assigneeId) ?? null) : null,
          mine: w.assigneeId === ctx.userId,
          overdue: !!w.dueAt && w.dueAt.getTime() < now && !["done", "cancelled"].includes(w.status),
          request: { ...r, assetName: r.assetId ? (asts.get(r.assetId) ?? null) : null },
        })),
      };
    },
    { params: orgParam, query: t.Object({ team: teamQ, status: t.Optional(t.String()), mine: t.Optional(t.String()) }), detail: { summary: "The work-order queue", tags: ["facilities"] } },
  )
  .patch(
    "/api/orgs/:org/facilities/work-orders/:id",
    async ({ request, set, params, query, body }) => {
      const ctx = await access(request, set, params.org, query.team);
      if ("error" in ctx) return ctx;
      if (!ctx.manager) return deny(set, 403, "only the facilities team edits work orders");
      const w = await oneWorkOrder(ctx.v.orgId, params.id);
      if (!w) return deny(set, 404, "not found");
      if (w.status === "done" || w.status === "cancelled") return deny(set, 409, "the work order is finished");
      const patch: Partial<typeof workOrders.$inferInsert> = { updatedAt: new Date() };
      if (body.title !== undefined) {
        if (!body.title.trim()) return deny(set, 400, "the title can't be empty");
        patch.title = body.title.trim().slice(0, 200);
      }
      if (body.instructions !== undefined) patch.instructions = body.instructions.trim().slice(0, 5000);
      if (body.priority !== undefined) patch.priority = body.priority;
      if (body.dueAt !== undefined) patch.dueAt = body.dueAt ? new Date(body.dueAt) : null;
      if (body.scheduledFor !== undefined) patch.scheduledFor = body.scheduledFor ? new Date(body.scheduledFor) : null;
      const reassigned = body.assigneeId !== undefined && body.assigneeId !== w.assigneeId;
      if (reassigned) {
        if (body.assigneeId && !(await staff(ctx.v.orgId)).technicians.has(body.assigneeId)) return deny(set, 400, "that person isn't a technician of Facilities");
        patch.assigneeId = body.assigneeId;
        if (w.status === "open" && body.assigneeId) patch.status = "assigned";
        if (w.status === "assigned" && !body.assigneeId) patch.status = "open";
      }
      const r = (await oneRequest(ctx.v.orgId, w.requestId))!;
      await db.transaction(async (tx) => {
        await tx.update(workOrders).set(patch).where(eq(workOrders.id, w.id));
        if (reassigned) {
          const names = await userNames([body.assigneeId]);
          await event(tx, ctx, w.requestId, { kind: "wo_assigned", workOrderId: w.id, note: `${w.code} → ${body.assigneeId ? (names.get(body.assigneeId) ?? "?") : "—"}` });
        } else await event(tx, ctx, w.requestId, { kind: "wo_edited", workOrderId: w.id, note: w.code });
        if (patch.status) await syncRequest(tx, ctx, r);
      });
      if (reassigned && body.assigneeId) await notify(ctx, [body.assigneeId], { title: `${w.code} · ${patch.title ?? w.title}`, body: r.locationText ?? r.code, requestId: r.id });
      return { ok: true };
    },
    {
      params: idParam,
      query: t.Object({ team: teamQ }),
      body: t.Object({ title: t.Optional(t.String({ maxLength: 200 })), instructions: t.Optional(t.String({ maxLength: 5000 })), assigneeId: nullableUuid, dueAt: nullableDate, scheduledFor: nullableDate, priority: t.Optional(priorityT) }),
      detail: { summary: "Edit / reassign a work order", tags: ["facilities"] },
    },
  )
  .post(
    "/api/orgs/:org/facilities/work-orders/:id/actions",
    async ({ request, set, params, query, body }) => {
      const ctx = await access(request, set, params.org, query.team);
      if ("error" in ctx) return ctx;
      const w = await oneWorkOrder(ctx.v.orgId, params.id);
      if (!w) return deny(set, 404, "not found");
      const res = workOrderAction(w, body.action, { manager: ctx.manager, technician: ctx.technician, assignee: !!w.assigneeId && w.assigneeId === ctx.userId }, { note: body.note, resolution: body.resolution, laborMinutes: body.laborMinutes });
      if ("error" in res) return deny(set, res.error.startsWith("only") ? 403 : 409, res.error);
      const r = (await oneRequest(ctx.v.orgId, w.requestId))!;
      if (!isOpenRequest(r.status) && body.action !== "cancel") return deny(set, 409, "the request isn't open");
      const now = new Date();
      const note = clean(body.note, 2000);
      const to = await db.transaction(async (tx) => {
        const patch: Partial<WorkOrder> = { status: res.to, updatedAt: now };
        if (res.claim) patch.assigneeId = ctx.userId;
        if (body.action === "start") patch.startedAt = w.startedAt ?? now;
        if (body.action === "hold") patch.holdReason = note;
        if (body.action === "resume") patch.holdReason = null;
        if (body.action === "complete") {
          patch.completedAt = now;
          patch.startedAt = w.startedAt ?? now;
          patch.holdReason = null;
          patch.resolution = clean(body.resolution, 5000);
          patch.cause = clean(body.cause, 1000);
          patch.laborMinutes = body.laborMinutes ?? null;
          patch.parts = clean(body.parts, 2000);
        }
        await tx.update(workOrders).set(patch).where(eq(workOrders.id, w.id));
        await event(tx, ctx, r.id, { kind: `wo_${body.action}`, from: w.status, to: res.to, workOrderId: w.id, note: body.action === "complete" ? patch.resolution : note ? `${w.code}: ${note}` : w.code });
        return syncRequest(tx, ctx, r);
      });
      const title = `${r.code} · ${r.title}`;
      if (to !== r.status) await notify(ctx, [r.requesterId], { title, body: to, requestId: r.id });
      if (body.action === "hold" || (body.action === "complete" && to === "resolved")) {
        const st = await staff(ctx.v.orgId);
        await notify(ctx, st.managers, { title: `${w.code} · ${w.title}`, body: `${body.action}${note ? `: ${note}` : ""}`, requestId: r.id });
      }
      return { ok: true, status: res.to, request: to };
    },
    {
      params: idParam,
      query: t.Object({ team: teamQ }),
      body: t.Object({
        action: t.Union(WORK_ORDER_ACTIONS.map((a) => t.Literal(a))),
        note: nullableStr(2000),
        resolution: nullableStr(5000),
        cause: nullableStr(1000),
        laborMinutes: t.Optional(t.Union([t.Integer({ minimum: 0, maximum: 100000 }), t.Null()])),
        parts: nullableStr(2000),
      }),
      detail: { summary: "Work on a work order", tags: ["facilities"] },
    },
  )
  // ---------------------------------------------------------------- photos
  .post(
    "/api/orgs/:org/facilities/requests/:id/photos",
    async ({ request, set, params, query }) => {
      const ctx = await access(request, set, params.org, query.team);
      if ("error" in ctx) return ctx;
      const r = await oneRequest(ctx.v.orgId, params.id);
      if (!r) return deny(set, 404, "not found");
      const stage = (query.stage ?? "report") as PhotoStage;
      if (!PHOTO_STAGES.includes(stage)) return deny(set, 400, "stage is report, before or after");
      const staffer = ctx.manager || ctx.technician;
      if (!staffer && !(r.requesterId === ctx.userId && stage === "report")) return deny(set, 403, "only the requester and the facilities staff add photos");
      if (!staffer && !isOpenRequest(r.status)) return deny(set, 409, "the request isn't open");
      let workOrderId: string | null = null;
      if (query.workOrder) {
        const w = await oneWorkOrder(ctx.v.orgId, query.workOrder);
        if (!w || w.requestId !== r.id) return deny(set, 400, "that work order isn't this request's");
        workOrderId = w.id;
      }
      const [{ n }] = (await db.select({ n: sql<number>`count(*)::int` }).from(photos).where(eq(photos.requestId, r.id))) as [{ n: number }];
      if (n >= MAX_PHOTOS) return deny(set, 409, `at most ${MAX_PHOTOS} photos per request`);
      const buf = await readBody(request, PHOTO_MAX);
      if (!buf) return deny(set, 413, "a photo of at most 8 MB");
      const mime = sniffImage(buf);
      if (!mime || !PHOTO_TYPES.has(mime)) return deny(set, 415, "PNG, JPEG or WebP");
      const [p] = await db.insert(photos).values({ organizationId: ctx.v.orgId, requestId: r.id, workOrderId, stage, data: buf, mime, bytes: buf.length, createdBy: ctx.userId }).returning({ id: photos.id });
      await event(db, ctx, r.id, { kind: "photo", note: stage, workOrderId });
      return { id: p!.id, url: photoUrl(ctx.v.orgSlug, p!.id) };
    },
    { params: idParam, query: t.Object({ team: teamQ, stage: t.Optional(t.String()), workOrder: t.Optional(t.String({ format: "uuid" })) }), parse: "none", detail: { summary: "Add a photo", tags: ["facilities"] } },
  )
  .get(
    "/api/orgs/:org/facilities/photos/:id",
    async ({ request, set, params }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      const [p] = await db.select({ data: photos.data, mime: photos.mime }).from(photos).where(and(eq(photos.organizationId, ctx.v.orgId), eq(photos.id, params.id)));
      if (!p) return deny(set, 404, "not found");
      const etag = `"${createHash("sha256").update(params.id).digest("hex").slice(0, 32)}"`;
      const headers = { etag, "content-type": p.mime, "cache-control": "private, max-age=86400", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'" };
      if (request.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers });
      return new Response(new Uint8Array(p.data), { headers });
    },
    { params: idParam },
  )
  .delete(
    "/api/orgs/:org/facilities/photos/:id",
    async ({ request, set, params }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      const [p] = await db.select({ id: photos.id, by: photos.createdBy, requestId: photos.requestId }).from(photos).where(and(eq(photos.organizationId, ctx.v.orgId), eq(photos.id, params.id)));
      if (!p) return deny(set, 404, "not found");
      if (!ctx.manager && p.by !== ctx.userId) return deny(set, 403, "only who added it or the facilities team removes a photo");
      await db.delete(photos).where(eq(photos.id, p.id));
      await event(db, ctx, p.requestId, { kind: "photo_removed" });
      return { ok: true };
    },
    { params: idParam },
  )
  // ---------------------------------------------------------------- settings
  .put(
    "/api/orgs/:org/facilities/settings",
    async ({ request, set, params, query, body }) => {
      const ctx = await access(request, set, params.org, query.team);
      if ("error" in ctx) return ctx;
      if (!ctx.manager) return deny(set, 403, "only the facilities team changes the settings");
      const patch: Partial<typeof settings.$inferInsert> = { updatedAt: new Date() };
      if (body.resolvedVisibleHours !== undefined) patch.resolvedVisibleHours = body.resolvedVisibleHours;
      if (body.requestPrefix !== undefined) patch.requestPrefix = body.requestPrefix.trim();
      if (body.workOrderPrefix !== undefined) patch.workOrderPrefix = body.workOrderPrefix.trim();
      if (body.sla !== undefined) {
        for (const p of PRIORITIES) {
          const s = body.sla[p];
          if (s.respond > s.resolve) return deny(set, 400, `${p}: responding can't take longer than resolving`);
        }
        patch.sla = body.sla;
      }
      await db.insert(settings).values({ organizationId: ctx.v.orgId, ...patch }).onConflictDoUpdate({ target: settings.organizationId, set: patch });
      return loadSettings(ctx.v.orgId);
    },
    {
      params: orgParam,
      query: t.Object({ team: teamQ }),
      body: t.Object({
        resolvedVisibleHours: t.Optional(t.Integer({ minimum: 0, maximum: MAX_RESOLVED_VISIBLE_HOURS })),
        requestPrefix: t.Optional(t.String({ maxLength: 12 })),
        workOrderPrefix: t.Optional(t.String({ maxLength: 12 })),
        sla: t.Optional(t.Object({ low: slaT, medium: slaT, high: slaT, urgent: slaT })),
      }),
      detail: { summary: "Facilities settings", tags: ["facilities"] },
    },
  )
  // ---------------------------------------------------------------- map & pickers
  .get(
    "/api/orgs/:org/facilities/map",
    async ({ request, set, params }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      const s = await loadSettings(ctx.v.orgId);
      const since = new Date(Date.now() - s.resolvedVisibleHours * H);
      const rows = await db
        .select()
        .from(requests)
        .where(
          and(
            eq(requests.organizationId, ctx.v.orgId),
            isNotNull(requests.lat),
            or(inArray(requests.status, [...OPEN_REQUEST]), and(inArray(requests.status, ["resolved", "closed"]), gte(requests.resolvedAt, since))),
          ),
        )
        .orderBy(desc(requests.createdAt))
        .limit(1000);
      const now = Date.now();
      return {
        resolvedVisibleHours: s.resolvedVisibleHours,
        pins: rows
          .map((r) => ({ id: r.id, code: r.code, title: r.title, category: r.category, priority: r.priority, status: r.status, lat: r.lat!, lng: r.lng!, color: pinColor(r, s.resolvedVisibleHours, now), createdAt: r.createdAt, resolvedAt: r.resolvedAt, mine: r.requesterId === ctx.userId }))
          .filter((p) => p.color),
      };
    },
    { params: orgParam, detail: { summary: "Service-request pins for the sensor map", tags: ["facilities"] } },
  )
  .get(
    "/api/orgs/:org/facilities/assets",
    async ({ request, set, params }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      const rows = await db
        .select({ id: assets.id, name: assets.asset_name, type: assets.asset_type, parentId: assets.parent_asset_id, coords: assets.asset_coords })
        .from(assets)
        .where(eq(assets.organization_id, ctx.v.orgId))
        .orderBy(asc(assets.asset_name))
        .limit(5000);
      return { assets: rows.map((a) => ({ ...a, coords: (a.coords as { latitude: number; longitude: number } | null) ?? null })) };
    },
    { params: orgParam, detail: { summary: "Places to report from", tags: ["facilities"] } },
  );
