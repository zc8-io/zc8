// Alerts app API (DECISIONS.md D21) -- per org, needs the `alerts` app:
//   GET    /api/orgs/:org/alerts                     rules + picker options (devices with their sensors; players for owners/admins)
//   POST   /api/orgs/:org/alerts/rules               create
//   PATCH  /api/orgs/:org/alerts/rules/:id           update (resets state to ok when the condition changes)
//   DELETE /api/orgs/:org/alerts/rules/:id
//   POST   /api/orgs/:org/alerts/rules/:id/test      evaluate now, without notifying
//   GET    /api/orgs/:org/alerts/events              history (?from&to&ruleId&open=true)
//   POST   /api/orgs/:org/alerts/events/:id/resolve  close an open event by hand (rule goes back to ok)
//   GET    /api/orgs/:org/alerts/summary             counts for the dashboard (last 30 days)
// Per user, any org:
//   GET    /api/me/notifications                     latest notifications + unread count
//   POST   /api/me/notifications/read                { ids? } -- none = mark all read
import { Elysia, t } from "elysia";
import { appView, isDeniedView, type DeviceScope } from "../access/app-view";
import { and, asc, desc, eq, gte, inArray, isNull, lt, sql } from "drizzle-orm";
import { db, ownerDb } from "../db/client";
import { auth } from "../lib/auth";
import { organization, teamMember } from "../db/auth/schema";
import { devices, sensors } from "../db/schema";
import { visibleGroups } from "../data/groups";
import { players } from "../db/kiosk/schema";
import { sites } from "../db/sites/schema";
import { SITE_CHECKS } from "../db/alerts/schema";
import {
  ALERT_AGGREGATES,
  ALERT_COMPARE,
  ALERT_MODES,
  ALERT_OPERATORS,
  ALERT_SEVERITIES,
  alertEvents,
  alertRules,
  notifications,
} from "../db/alerts/schema";
import { isDenied, resolveAccess } from "../access/guard";
import { listOrgSensors } from "../data/registry";
import { evaluate } from "../alerts/scheduled";
import { describe } from "../alerts/engine";

type Set = { status?: number | string };

async function access(request: Request, set: Set, orgSlug: string) {
  const a = await resolveAccess(request, ["alerts"], { orgParam: "org" }, { org: orgSlug });
  if (isDenied(a)) {
    set.status = a.status;
    return { error: a.error } as const;
  }
  if (a.kind !== "user") {
    set.status = 400;
    return { error: "alerts are per user/org" } as const;
  }
  const view = await appView(a, "alerts");
  if (isDeniedView(view)) {
    set.status = view.status;
    return { error: view.error } as const;
  }
  return { orgId: a.orgId, orgSlug: a.orgSlug, userId: a.userId, role: a.role, scope: view as DeviceScope };
}

const lit = <T extends string>(xs: readonly T[]) => t.Union(xs.map((x) => t.Literal(x)));
const ruleBody = t.Object({
  name: t.String({ minLength: 1, maxLength: 120 }),
  mode: lit(ALERT_MODES),
  enabled: t.Optional(t.Boolean()),
  severity: t.Optional(lit(ALERT_SEVERITIES)),
  teamId: t.Optional(t.Union([t.String({ format: "uuid" }), t.Null()])),
  // live/query rules: the device and sensor watched. agent_offline: playerId (null = every player).
  deviceId: t.Optional(t.Union([t.String({ format: "uuid" }), t.Null()])),
  sensorId: t.Optional(t.Union([t.String({ format: "uuid" }), t.Null()])),
  // D58: or a group (device, asset or sensor group) -- fires when any member meets the condition.
  groupId: t.Optional(t.Union([t.String({ format: "uuid" }), t.Null()])),
  sensorType: t.Optional(t.String({ maxLength: 80 })),
  playerId: t.Optional(t.Union([t.String({ format: "uuid" }), t.Null()])),
  // site (D84): the site watched (null = every site of the org) and what to watch.
  siteId: t.Optional(t.Union([t.String({ format: "uuid" }), t.Null()])),
  siteCheck: t.Optional(lit(SITE_CHECKS)),
  aggregate: t.Optional(lit(ALERT_AGGREGATES)),
  windowMinutes: t.Optional(t.Integer({ minimum: 1, maximum: 60 * 24 * 31 })),
  compareTo: t.Optional(lit(ALERT_COMPARE)),
  operator: lit(ALERT_OPERATORS),
  threshold: t.Number(),
  checkEveryMinutes: t.Optional(t.Integer({ minimum: 1, maximum: 60 * 24 })),
  cooldownMinutes: t.Optional(t.Integer({ minimum: 0, maximum: 60 * 24 * 7 })),
  notifyEmails: t.Optional(t.Array(t.String({ format: "email" }), { maxItems: 20 })),
  notifyInApp: t.Optional(t.Boolean()),
  locale: t.Optional(t.String()),
  // Fire -> send a device command (DECISIONS.md D33).
  action: t.Optional(
    t.Union([t.Object({ kind: t.Literal("command"), deviceId: t.String({ format: "uuid" }), command: t.String({ maxLength: 60 }), params: t.Optional(t.Record(t.String(), t.Any())) }), t.Null()]),
  ),
});
type RuleBody = typeof ruleBody.static;

const isAdmin = (role: string | null | undefined) => role === "owner" || role === "admin";

// The target must be one of this org's devices (RLS-bound `db`), and the sensor one of its sensors.
// agent_offline rules (D50) watch players, which only org owners/admins manage.
// `mode` = the rule's mode after the change (a PATCH may not repeat it).
async function checkTarget(body: Partial<RuleBody>, orgId: string, who: { userId: string; role: string | null; scope?: DeviceScope }, mode: string): Promise<string | null> {
  if (mode === "site") {
    if (!isAdmin(who.role)) return "only org owners/admins can create site alerts";
    if (body.action) return "site alerts can't send device commands";
    if (body.siteId) {
      const [s] = await ownerDb.select({ id: sites.id }).from(sites).where(and(eq(sites.id, body.siteId), eq(sites.organizationId, orgId)));
      if (!s) return "unknown site";
    }
    return null;
  }
  if (mode === "agent_offline") {
    if (!isAdmin(who.role)) return "only org owners/admins can create player alerts";
    if (body.action) return "player alerts can't send device commands";
    if (body.playerId) {
      const [d] = await db.select({ id: players.id }).from(players).where(and(eq(players.id, body.playerId), eq(players.organizationId, orgId)));
      if (!d) return "unknown player";
    }
    return null;
  }
  if (body.action) {
    // The author must be allowed to command that device themselves (org owner/admin or team lead).
    const [d] = await db.select().from(devices).where(and(eq(devices.id, body.action.deviceId), eq(devices.organization_id, orgId)));
    if (!d) return "unknown action device";
    const { availableCommands } = await import("../lns/engine");
    if (!(await availableCommands(d.device_model)).some((c) => c.name === body.action!.command)) return `unknown command ${body.action.command} for ${d.device_model}`;
    let ok = isAdmin(who.role);
    if (!ok && d.team_id) {
      const [m] = await ownerDb.select({ role: teamMember.role }).from(teamMember).where(and(eq(teamMember.teamId, d.team_id), eq(teamMember.userId, who.userId)));
      ok = m?.role === "lead";
    }
    if (!ok) return "only org owners/admins and the device team's leads can attach a command to an alert";
  }
  if (body.groupId) {
    if (body.deviceId || body.sensorId) return "watch either a device or a group, not both";
    const g = (await visibleGroups(orgId, who)).find((x) => x.id === body.groupId);
    if (!g) return "unknown group";
  }
  if (body.deviceId) {
    const [d] = await db.select({ id: devices.id, team_id: devices.team_id, visibility: devices.visibility }).from(devices).where(and(eq(devices.id, body.deviceId), eq(devices.organization_id, orgId)));
    // A device restricted to another team is unknown to this author (D43).
    if (!d || (who.scope && !who.scope.sees(d))) return "unknown device";
  }
  if (body.sensorId) {
    const [s] = await db.select({ deviceId: sensors.device_id, type: sensors.sensor_type }).from(sensors).where(eq(sensors.id, body.sensorId));
    if (!s || (body.deviceId && s.deviceId !== body.deviceId)) return "the sensor doesn't belong to that device";
  }
  return null;
}

// A target given = the other one cleared (a rule watches a device or a group).
const target = (b: Partial<RuleBody>) => (b.groupId ? { deviceId: null, sensorId: null } : b.deviceId ? { groupId: null } : {});

const normalize = (b: Partial<RuleBody>) => ({
  ...target(b),
  ...b,
  ...(b.locale ? { locale: b.locale === "pt-BR" ? "pt-BR" : "en" } : {}),
  // Live rules always look at the latest reading.
  ...(b.mode === "live" ? { aggregate: "last" as const, compareTo: "threshold" as const } : {}),
  // Player rules: "how many players are offline > 0", checked every minute, no device.
  ...(b.mode === "agent_offline"
    ? { aggregate: "count" as const, compareTo: "threshold" as const, operator: ">" as const, threshold: 0, checkEveryMinutes: 1, deviceId: null, sensorId: null, groupId: null, sensorType: "", action: null }
    : b.mode
      ? { playerId: null }
      : {}),
  // Site rules: "how many sites have the problem > 0", checked every minute; threshold = disk % for "disk".
  ...(b.mode === "site"
    ? { aggregate: "count" as const, compareTo: "threshold" as const, operator: ">" as const, checkEveryMinutes: 1, deviceId: null, sensorId: null, groupId: null, sensorType: "", action: null, playerId: null }
    : b.mode
      ? { siteId: null, siteCheck: null }
      : {}),
});

const idParams = t.Object({ org: t.String(), id: t.String({ format: "uuid" }) });

export const alertRoutes = new Elysia()
  .get(
    "/api/orgs/:org/alerts",
    async ({ request, set, params }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      const [rules, opts, playerList, groups, siteList] = await Promise.all([
        db.select().from(alertRules).where(eq(alertRules.organizationId, ctx.orgId)).orderBy(desc(alertRules.createdAt)),
        listOrgSensors(ctx.orgId, ctx.scope),
        isAdmin(ctx.role)
          ? db.select({ id: players.id, name: players.name, state: players.agentState }).from(players).where(eq(players.organizationId, ctx.orgId)).orderBy(asc(players.name))
          : Promise.resolve([]),
        visibleGroups(ctx.orgId, ctx),
        isAdmin(ctx.role)
          ? ownerDb.select({ id: sites.id, name: sites.name, state: sites.agentState }).from(sites).where(eq(sites.organizationId, ctx.orgId)).orderBy(asc(sites.name))
          : Promise.resolve([]),
      ]);
      const sensorsByDevice = new Map<string, { id: string; type: string; label: string }[]>();
      for (const s of opts.sensors) sensorsByDevice.set(s.deviceId, [...(sensorsByDevice.get(s.deviceId) ?? []), { id: s.sensorId, type: s.sensorType, label: s.label }]);
      return {
        rules,
        devices: opts.devices.map((d) => ({ ...d, sensors: sensorsByDevice.get(d.id) ?? [] })),
        players: playerList,
        groups,
        sites: siteList,
      };
    },
    { params: t.Object({ org: t.String() }), detail: { summary: "Alert rules and picker options", tags: ["alerts"] } },
  )
  .post(
    "/api/orgs/:org/alerts/rules",
    async ({ request, set, params, body }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      const problem = (body.mode !== "agent_offline" && body.mode !== "site" && ((!body.deviceId && !body.groupId) || !body.sensorType) ? "a device (or a group) and a sensor type are required" : null) ?? (await checkTarget(body, ctx.orgId, ctx, body.mode));
      if (problem) {
        set.status = 400;
        return { error: problem };
      }
      const [row] = await db
        .insert(alertRules)
        .values({ ...normalize(body), name: body.name, mode: body.mode, operator: body.operator, threshold: body.threshold, organizationId: ctx.orgId, createdBy: ctx.userId })
        .returning();
      set.status = 201;
      return row;
    },
    { params: t.Object({ org: t.String() }), body: ruleBody, detail: { summary: "Create an alert rule", tags: ["alerts"] } },
  )
  .patch(
    "/api/orgs/:org/alerts/rules/:id",
    async ({ request, set, params, body }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      const [current] = await db.select({ mode: alertRules.mode, deviceId: alertRules.deviceId, groupId: alertRules.groupId, sensorType: alertRules.sensorType }).from(alertRules).where(and(eq(alertRules.id, params.id), eq(alertRules.organizationId, ctx.orgId)));
      if (!current) {
        set.status = 404;
        return { error: "rule not found" };
      }
      const mode = body.mode ?? current.mode;
      // Player rules are managed by org owners/admins only, whatever the change.
      if ((current.mode === "agent_offline" || current.mode === "site") && !isAdmin(ctx.role)) {
        set.status = 403;
        return { error: "only org owners/admins can change player alerts" };
      }
      const problem =
        (mode !== "agent_offline" && mode !== "site" && !(body.deviceId ?? current.deviceId) && !(body.groupId ?? current.groupId) ? "a device (or a group) and a sensor type are required" : null) ??
        (await checkTarget(body, ctx.orgId, ctx, mode));
      if (problem) {
        set.status = 400;
        return { error: problem };
      }
      const conditionChanged = ["mode", "deviceId", "sensorId", "groupId", "sensorType", "playerId", "siteId", "siteCheck", "aggregate", "windowMinutes", "compareTo", "operator", "threshold"].some((k) => k in body);
      const [row] = await db
        .update(alertRules)
        .set({ ...normalize({ ...body, mode }), updatedAt: new Date(), ...(conditionChanged || body.enabled === false ? { state: "ok" as const, lastEvaluatedAt: null } : {}) })
        .where(and(eq(alertRules.id, params.id), eq(alertRules.organizationId, ctx.orgId)))
        .returning();
      if (!row) {
        set.status = 404;
        return { error: "rule not found" };
      }
      if (conditionChanged || body.enabled === false) {
        await db.update(alertEvents).set({ resolvedAt: new Date() }).where(and(eq(alertEvents.ruleId, row.id), isNull(alertEvents.resolvedAt)));
      }
      return row;
    },
    { params: idParams, body: t.Partial(ruleBody), detail: { summary: "Update an alert rule", tags: ["alerts"] } },
  )
  .delete(
    "/api/orgs/:org/alerts/rules/:id",
    async ({ request, set, params }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      const [row] = await db.delete(alertRules).where(and(eq(alertRules.id, params.id), eq(alertRules.organizationId, ctx.orgId))).returning({ id: alertRules.id });
      if (!row) {
        set.status = 404;
        return { error: "rule not found" };
      }
      return { ok: true };
    },
    { params: idParams, detail: { summary: "Delete an alert rule", tags: ["alerts"] } },
  )
  .post(
    "/api/orgs/:org/alerts/rules/:id/test",
    async ({ request, set, params }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      const [rule] = await db.select().from(alertRules).where(and(eq(alertRules.id, params.id), eq(alertRules.organizationId, ctx.orgId)));
      if (!rule) {
        set.status = 404;
        return { error: "rule not found" };
      }
      const o = await evaluate(rule, ctx.orgSlug);
      return { ...o, message: o.error ? null : describe(rule, o) };
    },
    { params: idParams, detail: { summary: "Evaluate a rule now (no notifications)", tags: ["alerts"] } },
  )
  .get(
    "/api/orgs/:org/alerts/events",
    async ({ request, set, params, query }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      const where = [eq(alertEvents.organizationId, ctx.orgId)];
      if (query.from) where.push(gte(alertEvents.startedAt, new Date(query.from)));
      if (query.to) where.push(lt(alertEvents.startedAt, new Date(query.to)));
      if (query.ruleId) where.push(eq(alertEvents.ruleId, query.ruleId));
      if (query.open === "true") where.push(isNull(alertEvents.resolvedAt));
      return db
        .select({
          id: alertEvents.id,
          ruleId: alertEvents.ruleId,
          rule: alertRules.name,
          sensorType: alertRules.sensorType,
          deviceId: alertRules.deviceId,
          severity: alertEvents.severity,
          value: alertEvents.value,
          message: alertEvents.message,
          startedAt: alertEvents.startedAt,
          resolvedAt: alertEvents.resolvedAt,
        })
        .from(alertEvents)
        .innerJoin(alertRules, eq(alertRules.id, alertEvents.ruleId))
        .where(and(...where))
        .orderBy(desc(alertEvents.startedAt))
        .limit(Math.min(Number(query.limit ?? 200) || 200, 1000));
    },
    {
      params: t.Object({ org: t.String() }),
      query: t.Object({
        from: t.Optional(t.String({ format: "date-time" })),
        to: t.Optional(t.String({ format: "date-time" })),
        ruleId: t.Optional(t.String({ format: "uuid" })),
        open: t.Optional(t.String()),
        limit: t.Optional(t.String()),
      }),
      detail: { summary: "Alert history", tags: ["alerts"] },
    },
  )
  .post(
    "/api/orgs/:org/alerts/events/:id/resolve",
    async ({ request, set, params }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      const [ev] = await db
        .update(alertEvents)
        .set({ resolvedAt: new Date() })
        .where(and(eq(alertEvents.id, params.id), eq(alertEvents.organizationId, ctx.orgId), isNull(alertEvents.resolvedAt)))
        .returning();
      if (!ev) {
        set.status = 404;
        return { error: "open event not found" };
      }
      await db.update(alertRules).set({ state: "ok" }).where(eq(alertRules.id, ev.ruleId));
      return { ok: true };
    },
    { params: idParams, detail: { summary: "Resolve an open alert by hand", tags: ["alerts"] } },
  )
  .get(
    "/api/orgs/:org/alerts/summary",
    async ({ request, set, params }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      const since = new Date(Date.now() - 30 * 86_400_000);
      const [bySeverity, perDay, topRules, open] = await Promise.all([
        db
          .select({ severity: alertEvents.severity, n: sql<number>`count(*)::int` })
          .from(alertEvents)
          .where(and(eq(alertEvents.organizationId, ctx.orgId), gte(alertEvents.startedAt, since)))
          .groupBy(alertEvents.severity),
        db
          .select({ day: sql<string>`to_char(date_trunc('day', ${alertEvents.startedAt}), 'YYYY-MM-DD')`, n: sql<number>`count(*)::int` })
          .from(alertEvents)
          .where(and(eq(alertEvents.organizationId, ctx.orgId), gte(alertEvents.startedAt, since)))
          .groupBy(sql`1`)
          .orderBy(sql`1`),
        db
          .select({ ruleId: alertEvents.ruleId, rule: alertRules.name, n: sql<number>`count(*)::int` })
          .from(alertEvents)
          .innerJoin(alertRules, eq(alertRules.id, alertEvents.ruleId))
          .where(and(eq(alertEvents.organizationId, ctx.orgId), gte(alertEvents.startedAt, since)))
          .groupBy(alertEvents.ruleId, alertRules.name)
          .orderBy(sql`3 desc`)
          .limit(5),
        db
          .select({ n: sql<number>`count(*)::int` })
          .from(alertEvents)
          .where(and(eq(alertEvents.organizationId, ctx.orgId), isNull(alertEvents.resolvedAt))),
      ]);
      return { since, bySeverity, perDay, topRules, open: open[0]?.n ?? 0 };
    },
    { params: t.Object({ org: t.String() }), detail: { summary: "Alert counts, last 30 days", tags: ["alerts"] } },
  )
  // A user's notifications span all their orgs: owner pool, always filtered by the session's user.
  .get(
    "/api/me/notifications",
    async ({ request, set }) => {
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session) {
        set.status = 401;
        return { error: "sign in required" };
      }
      const [items, unread] = await Promise.all([
        ownerDb
          .select({
            id: notifications.id,
            severity: notifications.severity,
            title: notifications.title,
            body: notifications.body,
            link: notifications.link,
            readAt: notifications.readAt,
            createdAt: notifications.createdAt,
            org: organization.slug,
          })
          .from(notifications)
          .innerJoin(organization, eq(organization.id, notifications.organizationId))
          .where(eq(notifications.userId, session.user.id))
          .orderBy(desc(notifications.createdAt))
          .limit(30),
        ownerDb
          .select({ n: sql<number>`count(*)::int` })
          .from(notifications)
          .where(and(eq(notifications.userId, session.user.id), isNull(notifications.readAt))),
      ]);
      return { items, unread: unread[0]?.n ?? 0 };
    },
    { detail: { summary: "My notifications", tags: ["alerts"] } },
  )
  .post(
    "/api/me/notifications/read",
    async ({ request, set, body }) => {
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session) {
        set.status = 401;
        return { error: "sign in required" };
      }
      const where = [eq(notifications.userId, session.user.id), isNull(notifications.readAt)];
      if (body.ids?.length) where.push(inArray(notifications.id, body.ids));
      await ownerDb.update(notifications).set({ readAt: new Date() }).where(and(...where));
      return { ok: true };
    },
    { body: t.Object({ ids: t.Optional(t.Array(t.String({ format: "uuid" }), { maxItems: 200 })) }), detail: { summary: "Mark notifications read", tags: ["alerts"] } },
  );
