// OpenProject integration (DECISIONS.md D63): an org connects its OpenProject instance (host + API
// token, like a ChirpStack server); zc8 mirrors its projects and work packages (src/pm/sync.ts) and
// shows, on devices, assets, sensors, spaces and warehouse items, the work linked to them. zc8 never
// keeps tasks of its own: "New task" creates the work package IN OpenProject, with the zc8 link
// token in its description, and the mirror brings it back.
//
//   owners/admins   GET/POST/PATCH/DELETE /api/orgs/:org/pm/connections[/:id], POST .../:id/sync
//   every member    GET  /api/orgs/:org/pm/tasks?kind=&id=&open=&q=     the mirror (+ OpenProject links)
//                   GET  /api/orgs/:org/pm/open-counts?kind=device      open tasks per linked thing
//                   GET  /api/orgs/:org/pm/connections/:id/projects/:project/types   (live, for the form)
//                   POST /api/orgs/:org/pm/tasks                        create in OpenProject
import { Elysia, t } from "elysia";
import { and, desc, eq, ilike, inArray, or, sql } from "drizzle-orm";
import { db } from "../db/client";
import { LINK_KINDS, pmConnections, pmProjects, pmTaskLinks, pmTasks, type LinkKind } from "../db/pm/schema";
import { assets, devices, sensors } from "../db/schema";
import { items } from "../db/inventory/schema";
import { requireOrgAdmin, requireOrgMember } from "../access/org-admin";
import { encryptSecret } from "../lib/secrets";
import { oneOf } from "../lib/one-of";
import { OpError, linkToken, op, opAll, wpUrl } from "../pm/openproject";
import { connOf, syncConnection, whoAmI } from "../pm/sync";

type Set = { status?: number | string };
const fail = (set: Set, status: number, error: string) => {
  set.status = status;
  return { error } as const;
};
const orgP = t.Object({ org: t.String() });
const idP = t.Object({ org: t.String(), id: t.String({ format: "uuid" }) });
const cleanUrl = (u: string) => u.trim().replace(/\/+$/, "").replace(/\/api\/v3$/, "");

const publicConn = (c: typeof pmConnections.$inferSelect, counts?: { tasks: number; open: number }) => ({
  id: c.id,
  name: c.name,
  provider: c.provider,
  baseUrl: c.baseUrl,
  projects: c.projects,
  linkField: c.linkField,
  enabled: c.enabled,
  lastSyncAt: c.lastSyncAt,
  lastError: c.lastError,
  tasks: counts?.tasks ?? 0,
  open: counts?.open ?? 0,
});

// Which of these links point at this org's things (RLS scopes the reads to the org).
async function validLinks(links: { kind: LinkKind; id: string }[]) {
  const by = (k: LinkKind) => links.filter((l) => l.kind === k).map((l) => l.id);
  const [d, a, s, i] = await Promise.all([
    by("device").length ? db.select({ id: devices.id }).from(devices).where(inArray(devices.id, by("device"))) : [],
    by("asset").length ? db.select({ id: assets.id }).from(assets).where(inArray(assets.id, by("asset"))) : [],
    by("sensor").length ? db.select({ id: sensors.id }).from(sensors).where(inArray(sensors.id, by("sensor"))) : [],
    by("item").length ? db.select({ id: items.id }).from(items).where(inArray(items.id, by("item"))) : [],
  ]);
  const ok = new Set([...d, ...a, ...s, ...i].map((r) => r.id));
  return links.filter((l) => ok.has(l.id));
}

export const pmRoutes = new Elysia()
  // ── connections (owners/admins) ─────────────────────────────────────────────────────────
  .get(
    "/api/orgs/:org/pm/connections",
    async ({ request, set, params }) => {
      const a = await requireOrgMember(request, set, params.org);
      if ("error" in a) return a;
      const rows = await db.select().from(pmConnections).orderBy(pmConnections.createdAt);
      const counts = await db
        .select({ c: pmTasks.connectionId, tasks: sql<number>`count(*)::int`, open: sql<number>`count(*) filter (where not ${pmTasks.isClosed})::int` })
        .from(pmTasks)
        .groupBy(pmTasks.connectionId);
      const by = new Map(counts.map((r) => [r.c, r]));
      const canAdmin = a.isPlatformAdmin || a.role === "owner" || a.role === "admin";
      return { canAdmin, connections: rows.map((c) => publicConn(c, by.get(c.id))) };
    },
    { params: orgP, detail: { summary: "OpenProject connections", tags: ["pm"] } },
  )
  .post(
    "/api/orgs/:org/pm/connections",
    async ({ request, set, params, body }) => {
      const a = await requireOrgAdmin(request, set, params.org);
      if ("error" in a) return a;
      const baseUrl = cleanUrl(body.baseUrl);
      try {
        await whoAmI({ baseUrl, token: body.apiToken });
      } catch (err) {
        return fail(set, 400, (err as Error).message);
      }
      const [c] = await db
        .insert(pmConnections)
        .values({ organizationId: a.org.id, name: body.name, baseUrl, apiTokenEnc: encryptSecret(body.apiToken), projects: body.projects ?? [], linkField: body.linkField || null })
        .returning();
      void syncConnection(c!).catch((err) => console.warn(`[pm] first sync of ${c!.name}: ${(err as Error).message}`));
      return publicConn(c!);
    },
    {
      params: orgP,
      body: t.Object({
        name: t.String({ minLength: 1, maxLength: 120 }),
        baseUrl: t.String({ pattern: "^https?://", maxLength: 300 }),
        apiToken: t.String({ minLength: 8, maxLength: 400 }),
        projects: t.Optional(t.Array(t.String({ maxLength: 120 }), { maxItems: 200 })),
        linkField: t.Optional(t.Nullable(t.String({ pattern: "^customField[0-9]+$" }))),
      }),
      detail: { summary: "Connect an OpenProject instance (token checked first)", tags: ["pm"] },
    },
  )
  .patch(
    "/api/orgs/:org/pm/connections/:id",
    async ({ request, set, params, body }) => {
      const a = await requireOrgAdmin(request, set, params.org);
      if ("error" in a) return a;
      const [c] = await db.select().from(pmConnections).where(eq(pmConnections.id, params.id));
      if (!c) return fail(set, 404, "connection not found");
      const baseUrl = body.baseUrl ? cleanUrl(body.baseUrl) : c.baseUrl;
      if (body.apiToken || body.baseUrl) {
        try {
          await whoAmI(body.apiToken ? { baseUrl, token: body.apiToken } : { ...connOf(c), baseUrl });
        } catch (err) {
          return fail(set, 400, (err as Error).message);
        }
      }
      const scopeChanged = body.projects !== undefined || body.linkField !== undefined || body.baseUrl !== undefined;
      const [u] = await db
        .update(pmConnections)
        .set({
          ...(body.name ? { name: body.name } : {}),
          baseUrl,
          ...(body.apiToken ? { apiTokenEnc: encryptSecret(body.apiToken) } : {}),
          ...(body.projects !== undefined ? { projects: body.projects } : {}),
          ...(body.linkField !== undefined ? { linkField: body.linkField || null } : {}),
          ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
          // A different scope: read everything again next time.
          ...(scopeChanged ? { cursor: null } : {}),
        })
        .where(eq(pmConnections.id, c.id))
        .returning();
      return publicConn(u!);
    },
    {
      params: idP,
      body: t.Object({
        name: t.Optional(t.String({ minLength: 1, maxLength: 120 })),
        baseUrl: t.Optional(t.String({ pattern: "^https?://", maxLength: 300 })),
        apiToken: t.Optional(t.String({ minLength: 8, maxLength: 400 })),
        projects: t.Optional(t.Array(t.String({ maxLength: 120 }), { maxItems: 200 })),
        linkField: t.Optional(t.Nullable(t.String({ pattern: "^(customField[0-9]+)?$" }))),
        enabled: t.Optional(t.Boolean()),
      }),
      detail: { summary: "Change an OpenProject connection", tags: ["pm"] },
    },
  )
  .delete(
    "/api/orgs/:org/pm/connections/:id",
    async ({ request, set, params }) => {
      const a = await requireOrgAdmin(request, set, params.org);
      if ("error" in a) return a;
      // Drops zc8's mirror only; nothing changes in OpenProject.
      const gone = await db.delete(pmConnections).where(eq(pmConnections.id, params.id)).returning({ id: pmConnections.id });
      if (!gone.length) return fail(set, 404, "connection not found");
      return { ok: true };
    },
    { params: idP, detail: { summary: "Disconnect (drops the mirror; OpenProject untouched)", tags: ["pm"] } },
  )
  .post(
    "/api/orgs/:org/pm/connections/:id/sync",
    async ({ request, set, params }) => {
      const a = await requireOrgAdmin(request, set, params.org);
      if ("error" in a) return a;
      const [c] = await db.select().from(pmConnections).where(eq(pmConnections.id, params.id));
      if (!c) return fail(set, 404, "connection not found");
      try {
        return await syncConnection(c);
      } catch (err) {
        return fail(set, 502, (err as Error).message);
      }
    },
    { params: idP, detail: { summary: "Sync now", tags: ["pm"] } },
  )

  // ── the mirror (every member) ──────────────────────────────────────────────────────────
  .get(
    "/api/orgs/:org/pm/tasks",
    async ({ request, set, params, query }) => {
      const a = await requireOrgMember(request, set, params.org);
      if ("error" in a) return a;
      const conns = await db.select({ id: pmConnections.id, baseUrl: pmConnections.baseUrl }).from(pmConnections);
      const base = new Map(conns.map((c) => [c.id, c.baseUrl]));
      const where = [
        query.open === "0" ? undefined : query.open === "all" ? undefined : eq(pmTasks.isClosed, false),
        query.open === "0" ? eq(pmTasks.isClosed, true) : undefined,
        query.q ? or(ilike(pmTasks.subject, `%${query.q}%`), ilike(pmTasks.assignee, `%${query.q}%`), ilike(pmTasks.projectName, `%${query.q}%`)) : undefined,
        query.kind && query.id
          ? inArray(pmTasks.id, db.select({ id: pmTaskLinks.taskId }).from(pmTaskLinks).where(and(eq(pmTaskLinks.kind, query.kind as LinkKind), eq(pmTaskLinks.entityId, query.id.toLowerCase()))))
          : query.kind === "none"
            ? sql`jsonb_array_length(${pmTasks.links}) = 0`
            : undefined,
      ];
      const rows = await db
        .select()
        .from(pmTasks)
        .where(and(...where))
        .orderBy(desc(pmTasks.updatedAtExt))
        .limit(Math.min(Number(query.limit ?? 300) || 300, 1000));
      return {
        tasks: rows.map(({ organizationId: _o, syncedAt: _s, ...r }) => ({ ...r, url: wpUrl(base.get(r.connectionId) ?? "", r.externalId) })),
      };
    },
    {
      params: orgP,
      query: t.Object({
        kind: t.Optional(t.String({ pattern: "^(device|asset|sensor|item|none)$" })),
        id: t.Optional(t.String({ format: "uuid" })),
        open: t.Optional(t.String({ pattern: "^(1|0|all)$" })),
        q: t.Optional(t.String({ maxLength: 120 })),
        limit: t.Optional(t.String({ pattern: "^[0-9]{1,4}$" })),
      }),
      detail: { summary: "Mirrored OpenProject tasks (open by default)", tags: ["pm"] },
    },
  )
  .get(
    "/api/orgs/:org/pm/open-counts",
    async ({ request, set, params, query }) => {
      const a = await requireOrgMember(request, set, params.org);
      if ("error" in a) return a;
      const rows = await db
        .select({ id: pmTaskLinks.entityId, n: sql<number>`count(*)::int` })
        .from(pmTaskLinks)
        .innerJoin(pmTasks, eq(pmTasks.id, pmTaskLinks.taskId))
        .where(and(eq(pmTaskLinks.kind, query.kind as LinkKind), eq(pmTasks.isClosed, false)))
        .groupBy(pmTaskLinks.entityId);
      return { counts: Object.fromEntries(rows.map((r) => [r.id, r.n])) };
    },
    { params: orgP, query: t.Object({ kind: oneOf(LINK_KINDS) }), detail: { summary: "Open tasks per linked thing", tags: ["pm"] } },
  )
  .get(
    "/api/orgs/:org/pm/connections/:id/projects",
    async ({ request, set, params }) => {
      const a = await requireOrgMember(request, set, params.org);
      if ("error" in a) return a;
      return { projects: await db.select({ id: pmProjects.externalId, identifier: pmProjects.identifier, name: pmProjects.name }).from(pmProjects).where(and(eq(pmProjects.connectionId, params.id), eq(pmProjects.active, true))).orderBy(pmProjects.name) };
    },
    { params: idP, detail: { summary: "Mirrored projects of a connection", tags: ["pm"] } },
  )
  .get(
    "/api/orgs/:org/pm/connections/:id/projects/:project/types",
    async ({ request, set, params }) => {
      const a = await requireOrgMember(request, set, params.org);
      if ("error" in a) return a;
      const [c] = await db.select().from(pmConnections).where(eq(pmConnections.id, params.id));
      if (!c) return fail(set, 404, "connection not found");
      try {
        const types = await opAll(connOf(c), `/projects/${params.project}/types`);
        return { types: types.map((x) => ({ id: Number(x.id), name: String(x.name) })) };
      } catch (err) {
        return fail(set, err instanceof OpError && err.status === 404 ? 404 : 502, (err as Error).message);
      }
    },
    { params: t.Object({ org: t.String(), id: t.String({ format: "uuid" }), project: t.Numeric() }), detail: { summary: "Work package types of a project (live)", tags: ["pm"] } },
  )
  .post(
    "/api/orgs/:org/pm/tasks",
    async ({ request, set, params, body }) => {
      const a = await requireOrgMember(request, set, params.org);
      if ("error" in a) return a;
      const [c] = await db.select().from(pmConnections).where(and(eq(pmConnections.id, body.connectionId), eq(pmConnections.enabled, true)));
      if (!c) return fail(set, 404, "connection not found");
      const links = await validLinks((body.links ?? []).map((l) => ({ kind: l.kind as LinkKind, id: l.id.toLowerCase() })));
      if ((body.links ?? []).length !== links.length) return fail(set, 400, "a linked device/asset/sensor/item is not this organization's");
      // The link tokens and who asked, in the description (the token is the link the mirror reads).
      const urls = (body.linkUrls ?? {}) as Record<string, string>;
      const lines = [body.description?.trim() ?? "", "", "---", `Opened in zc8 by ${a.userName}.`, ...links.map((l) => `${linkToken(l.kind, l.id)}${urls[`${l.kind}:${l.id}`] ? ` ${urls[`${l.kind}:${l.id}`]}` : ""}`)];
      try {
        const wp = await op(connOf(c), `/projects/${body.projectId}/work_packages`, {
          method: "POST",
          body: {
            subject: body.subject,
            description: { format: "markdown", raw: lines.join("\n").trim() },
            ...(body.typeId ? { _links: { type: { href: `/api/v3/types/${body.typeId}` } } } : {}),
          },
        });
        void syncConnection(c).catch(() => undefined);
        return { id: Number(wp.id), url: wpUrl(c.baseUrl, Number(wp.id)) };
      } catch (err) {
        return fail(set, err instanceof OpError && err.status && err.status < 500 ? 400 : 502, (err as Error).message);
      }
    },
    {
      params: orgP,
      body: t.Object({
        connectionId: t.String({ format: "uuid" }),
        projectId: t.Integer({ minimum: 1 }),
        typeId: t.Optional(t.Integer({ minimum: 1 })),
        subject: t.String({ minLength: 1, maxLength: 255 }),
        description: t.Optional(t.String({ maxLength: 10_000 })),
        links: t.Optional(t.Array(t.Object({ kind: oneOf(LINK_KINDS), id: t.String({ format: "uuid" }) }), { maxItems: 50 })),
        // Optional zc8 URLs for each link ("device:{id}" -> URL), written next to the token so people can click through.
        linkUrls: t.Optional(t.Record(t.String(), t.String({ maxLength: 500 }))),
      }),
      detail: { summary: "Create a task in OpenProject (linked to zc8 things)", tags: ["pm"] },
    },
  );
