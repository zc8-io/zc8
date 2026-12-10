// Safety app routes (the org's safety committee: incidents, work KPIs, the lobby TV panels) --
// multi-tenant (DECISIONS.md D8): every call acts on one org's committee (src/safety/db.ts
// safetyCommitteeFor), stored in the main database's `committees` schema.
//
//   /api/safety/:system/panel             GET   the lobby panel's data (the Safety app's panel pages)
//   /api/safety/work/kpi                  GET / PUT
//   /api/safety/public/categories         GET / POST
//   /api/safety/:system/incidents[/:id]   GET POST PUT DELETE
//   /api/safety/shares                    GET / POST { system, label?, expiresAt? } -> token once (D76)
//   /api/safety/shares/:id                DELETE (revoke)
// :system = work | public. Every route acts on the caller's active org, which needs the "safety" app
// (src/access/guard.ts). Since D76 there are no anonymous reads: a kiosk reads a panel with its player
// token (/api/kiosk/me/safety/..., only panels its screens show) and the public a panel link
// (/api/shares/:token/safety/..., committees.panel_shares).
import { Elysia, t } from "elysia";
import { and, desc, eq, isNull } from "drizzle-orm";
import { panelShares } from "../db/committees/schema";
import { newShareToken } from "../safety/shares";
import { shareTokenHash } from "../kiosk/shares";
import { db } from "../db/client";
import { organization } from "../db/auth/schema";
import {
  safetyCommitteeFor,
  createIncident,
  createPublicCategory,
  deleteIncident,
  getWorkKpi,
  listIncidents,
  listPublicCategories,
  saveWorkKpi,
  updateIncident,
  type CommitteeRef,
} from "../safety/db";
import { buildPanel } from "../safety/panel";
import { isDenied, resolveAccess } from "../access/guard";

const systemParam = t.Union([t.Literal("work"), t.Literal("public")]);

const incidentBody = t.Object({
  year: t.Number(),
  month: t.Number(),
  day: t.Number(),
  severity: t.Union([t.Literal("red"), t.Literal("yellow")]),
  type: t.Optional(t.String()),
  category: t.Optional(t.String()),
  description: t.Optional(t.String()),
  notes: t.Optional(t.String()),
});

type Set = { status?: number | string };

// Private: the caller's org (safety app) -> its committee, plus who is acting.
async function privateCommittee(request: Request, set: Set): Promise<(CommitteeRef & { userId?: string }) | { error: string }> {
  const access = await resolveAccess(request, ["safety"]);
  if (isDenied(access)) {
    set.status = access.status;
    return { error: access.error };
  }
  if (access.kind !== "user") {
    set.status = 400;
    return { error: "the safety app is per user/org" };
  }
  return { ...(await safetyCommitteeFor(access.orgId)), userId: access.userId };
}


type Paths = { prefix: string; panel: string; kpi: string; categories: string; incidents: string };

const committeeRoutes = (p: Paths) =>
  new Elysia({ prefix: p.prefix })
  // Panel (TV screens): the month's incidents + streak count + the year's aggregations
  .get(
    `/:sistema/${p.panel}`,
    async ({ params, query, request, set }) => {
      const c = await privateCommittee(request, set);
      if ("error" in c) return c;
      return buildPanel(c, params.sistema, query.year, query.month);
    },
    {
      params: t.Object({ sistema: systemParam }),
      query: t.Object({ year: t.Number(), month: t.Number() }),
      detail: { summary: "Aggregated data for the TV panel", tags: ["safety"] },
    },
  )
  // KPI (man-hours / lost days) for the month — "work" system only
  .get(
    `/${p.kpi}`,
    async ({ query, request, set }) => {
      const c = await privateCommittee(request, set);
      if ("error" in c) return c;
      return getWorkKpi(c, query.year, query.month);
    },
    {
      query: t.Object({ year: t.Number(), month: t.Number() }),
      detail: { summary: "Man-hours and lost days for the month", tags: ["safety"] },
    },
  )
  .put(
    `/${p.kpi}`,
    async ({ body, request, set }) => {
      const c = await privateCommittee(request, set);
      if ("error" in c) return c;
      await saveWorkKpi(c, body.year, body.month, { manHours: body.manHours, lostDays: body.lostDays });
      return { ok: true };
    },
    {
      body: t.Object({ year: t.Number(), month: t.Number(), manHours: t.Number(), lostDays: t.Number() }),
      detail: { summary: "Save man-hours and lost days for the month", tags: ["safety"] },
    },
  )
  // Public (floating population) categories — persisted; "+ new" creates one here
  .get(
    `/${p.categories}`,
    async ({ request, set }) => {
      const c = await privateCommittee(request, set);
      if ("error" in c) return c;
      return listPublicCategories(c);
    },
    { detail: { summary: "List the floating-population categories", tags: ["safety"] } },
  )
  .post(
    `/${p.categories}`,
    async ({ body, request, set }) => {
      const c = await privateCommittee(request, set);
      if ("error" in c) return c;
      return createPublicCategory(c, body.name);
    },
    {
      body: t.Object({ name: t.String({ minLength: 1 }) }),
      detail: { summary: "Create a category (or return the existing one)", tags: ["safety"] },
    },
  )
  // List a month's incidents
  .get(
    `/:sistema/${p.incidents}`,
    async ({ params, query, request, set }) => {
      const c = await privateCommittee(request, set);
      if ("error" in c) return c;
      return listIncidents(c, params.sistema, query.year, query.month);
    },
    {
      params: t.Object({ sistema: systemParam }),
      query: t.Object({ year: t.Number(), month: t.Number() }),
      detail: { summary: "List a month's incidents", tags: ["safety"] },
    },
  )
  // Create an incident
  .post(
    `/:sistema/${p.incidents}`,
    async ({ params, body, request, set }) => {
      const c = await privateCommittee(request, set);
      if ("error" in c) return c;
      return createIncident(c, params.sistema, body, c.userId);
    },
    {
      params: t.Object({ sistema: systemParam }),
      body: incidentBody,
      detail: { summary: "Create an incident", tags: ["safety"] },
    },
  )
  // Edit an incident
  .put(
    `/:sistema/${p.incidents}/:id`,
    async ({ params, body, request, set }) => {
      const c = await privateCommittee(request, set);
      if ("error" in c) return c;
      const incident = await updateIncident(c, params.sistema, params.id, body);
      if (!incident) {
        set.status = 404;
        return { error: "Incident not found" };
      }
      return incident;
    },
    {
      params: t.Object({ sistema: systemParam, id: t.String({ format: "uuid" }) }),
      body: incidentBody,
      detail: { summary: "Edit an incident", tags: ["safety"] },
    },
  )
  // Delete an incident
  .delete(
    `/:sistema/${p.incidents}/:id`,
    async ({ params, request, set }) => {
      const c = await privateCommittee(request, set);
      if ("error" in c) return c;
      const ok = await deleteIncident(c, params.sistema, params.id);
      if (!ok) {
        set.status = 404;
        return { error: "Incident not found" };
      }
      return { ok: true };
    },
    {
      params: t.Object({ sistema: systemParam, id: t.String({ format: "uuid" }) }),
      detail: { summary: "Delete an incident", tags: ["safety"] },
    },
  );

// Public links to the lobby panels (D76): list, create (token shown once), revoke.
const shareRoutes = new Elysia({ prefix: "/safety/shares" })
  .get(
    "",
    async ({ request, set }) => {
      const c = await privateCommittee(request, set);
      if ("error" in c) return c;
      const rows = await db.select().from(panelShares).where(eq(panelShares.organizationId, c.organizationId)).orderBy(desc(panelShares.createdAt));
      return { shares: rows.map(({ tokenSha256: _t, ...r }) => r) };
    },
    { detail: { summary: "The org's public panel links", tags: ["safety"] } },
  )
  .post(
    "",
    async ({ request, set, body }) => {
      const c = await privateCommittee(request, set);
      if ("error" in c) return c;
      const token = newShareToken();
      const [row] = await db
        .insert(panelShares)
        .values({ organizationId: c.organizationId, system: body.system, tokenSha256: shareTokenHash(token), label: body.label?.trim() || null, expiresAt: body.expiresAt ? new Date(body.expiresAt) : null, createdBy: c.userId ?? null })
        .returning();
      set.status = 201;
      return { share: { ...row!, tokenSha256: undefined }, token };
    },
    {
      body: t.Object({ system: systemParam, label: t.Optional(t.String({ maxLength: 80 })), expiresAt: t.Optional(t.String({ format: "date-time" })) }),
      detail: { summary: "New public link to a lobby panel (token shown once)", tags: ["safety"] },
    },
  )
  .delete(
    "/:id",
    async ({ request, set, params }) => {
      const c = await privateCommittee(request, set);
      if ("error" in c) return c;
      const [row] = await db
        .update(panelShares)
        .set({ revokedAt: new Date() })
        .where(and(eq(panelShares.id, params.id), eq(panelShares.organizationId, c.organizationId), isNull(panelShares.revokedAt)))
        .returning({ id: panelShares.id });
      if (!row) {
        set.status = 404;
        return { error: "link not found" };
      }
      return { ok: true };
    },
    { params: t.Object({ id: t.String({ format: "uuid" }) }), detail: { summary: "Revoke a panel link", tags: ["safety"] } },
  );

// Under /api (src/index.ts): /api/safety/... (the pre-D50 /cipa/... addresses were dropped in D76)
export const safetyRoutes = new Elysia()
  .use(committeeRoutes({ prefix: "/safety", panel: "panel", kpi: "work/kpi", categories: "public/categories", incidents: "incidents" }))
  .use(shareRoutes);
