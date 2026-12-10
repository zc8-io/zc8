// xEV Charging (DECISIONS.md D60) -- the app over zc8's CSMS (services/input/ocpp). Open to every org
// member (org_apps audience "org"): members charge with their own app tag and see what it cost;
// managers (owners/admins, or a team granted manager on the app) run the chargers.
//
//   GET    /api/orgs/:org/ev                          chargers, connectors, live sessions, my month
//   POST   /api/orgs/:org/ev/chargers/:id/start       { connectorId }   start charging as me
//   POST   /api/orgs/:org/ev/sessions/:id/stop        my session (managers: any)
//   GET    /api/orgs/:org/ev/sessions?month=&all=1    sessions of a month (members: their own)
//   GET    /api/orgs/:org/ev/statement?month=&format=csv   totals per user and per charger
// Managers:
//   POST   /api/orgs/:org/ev/chargers                 { model, name, chargePointId, assetId? } -> password once
//   POST   /api/orgs/:org/ev/chargers/:id/password    rotate -> password once
//   DELETE /api/orgs/:org/ev/chargers/:id
//   POST   /api/orgs/:org/ev/chargers/:id/command     { action: Reset | UnlockConnector | TriggerMessage, payload }
//   GET    /api/orgs/:org/ev/admin                    tariffs, tags, members, groups (pickers)
//   PUT    /api/orgs/:org/ev/tariffs                  { scope, targetId, pricePerKwh, currency }
//   DELETE /api/orgs/:org/ev/tariffs/:id
//   POST   /api/orgs/:org/ev/tags                     { idTag, userId, label }  an RFID card
//   PATCH  /api/orgs/:org/ev/tags/:id                 { enabled?, label?, userId? }
//   DELETE /api/orgs/:org/ev/tags/:id
//
// Commands reach the charger as a NATS request on ocpp.cmd.{device} (the CSMS replica holding its
// socket answers with the charger's own reply); apps/api never speaks OCPP.
import { Elysia, t } from "elysia";
import { registerDevice } from "../devices/register";
import { and, asc, desc, eq, gte, inArray, lt, sql } from "drizzle-orm";
import { randomInt, createHash } from "node:crypto";
import { isChargerModel, CHARGER_MODELS } from "@zc8/types";
import { db, ownerDb } from "../db/client";
import { member, user } from "../db/auth/schema";
import { assets, deviceGroupDevices, devices, sensors } from "../db/schema";
import { orgApps } from "../db/projects/schema";
import { chargers, connectors, idTags, sessions, tariffs, TARIFF_SCOPES } from "../db/ev/schema";
import { isDenied, resolveAccess } from "../access/guard";
import { appView, isDeniedView } from "../access/app-view";
import { checkLimit } from "../billing/limits";
import { chargerCommand } from "../ev/command";
import { SMART_DEFAULTS, smartSettings } from "../ev/smart";
import { oneOf } from "../lib/one-of";
import { visibleGroups } from "../data/groups";
import { PUBLIC_URL } from "../lib/public-url";
import { setting } from "../settings/store";

type Set = { status?: number | string };
const fail = (set: Set, status: number, error: string) => {
  set.status = status;
  return { error } as const;
};
const pgCode = (err: unknown): string | undefined => (err as { code?: string })?.code ?? (err as { cause?: { code?: string } })?.cause?.code;
const token = (uuid: string) => uuid.replaceAll("-", "").toLowerCase();
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

// Charger passwords: 20 letters/digits -- what charger configuration pages accept everywhere.
const ALNUM = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789";
const newSecret = (n = 20) => Array.from({ length: n }, () => ALNUM[randomInt(ALNUM.length)]).join("");
// A member's app tag (OCPP idTag, max 20 chars).
const newAppTag = () => `ZC8${Array.from({ length: 17 }, () => "0123456789ABCDEF"[randomInt(16)]).join("")}`;

// Where chargers connect: OCPP_PUBLIC_URL, else PUBLIC_URL as ws(s)://{host}/ocpp/.
export const ocppUrl = () => {
  const explicit = setting("ocpp.publicUrl");
  if (explicit) return explicit.replace(/\/?$/, "/");
  const u = new URL(PUBLIC_URL || "http://localhost");
  return `${u.protocol === "https:" ? "wss" : "ws"}://${u.host}/ocpp/`;
};

// Month in the org's wall-clock time (same offset as reports, REPORTS_UTC_OFFSET_MINUTES).
function monthRange(month?: string): { start: Date; end: Date; key: string } {
  const offset = Number(process.env.REPORTS_UTC_OFFSET_MINUTES ?? -180);
  const nowLocal = new Date(Date.now() + offset * 60_000);
  const m = month && /^\d{4}-\d{2}$/.test(month) ? month : `${nowLocal.getUTCFullYear()}-${String(nowLocal.getUTCMonth() + 1).padStart(2, "0")}`;
  const [y, mo] = m.split("-").map(Number) as [number, number];
  return { start: new Date(Date.UTC(y, mo - 1, 1) - offset * 60_000), end: new Date(Date.UTC(y, mo, 1) - offset * 60_000), key: m };
}

async function ctxOf(request: Request, set: Set, org: string) {
  const a = await resolveAccess(request, ["ev"], { orgParam: "org" }, { org });
  if (isDenied(a)) return fail(set, a.status, a.error);
  if (a.kind !== "user") return fail(set, 400, "per user/org");
  const v = await appView(a, "ev");
  if (isDeniedView(v)) return fail(set, v.status, v.error);
  return { orgId: a.orgId, userId: a.userId, canManage: v.can("manage") };
}
type Ctx = { orgId: string; userId: string; canManage: boolean };

async function chargerOf(c: Ctx, id: string) {
  const [ch] = await db.select().from(chargers).where(and(eq(chargers.id, id), eq(chargers.organizationId, c.orgId)));
  return ch ?? null;
}

// One request to the charger through the CSMS (src/ev/command.ts).
const command = (ch: { registryDeviceId: string }, action: string, payload: Record<string, unknown>) => chargerCommand(ch.registryDeviceId, action, payload);

// The price in force per charger: its own, else its device's groups' (lowest), else the org's.
async function pricesFor(orgId: string, list: { id: string; registryDeviceId: string }[]) {
  const rows = await db.select().from(tariffs).where(eq(tariffs.organizationId, orgId));
  const groupIds = rows.filter((r) => r.scope === "group").map((r) => r.targetId!);
  const memberships = groupIds.length
    ? (await db.select({ g: deviceGroupDevices.device_group_id, d: deviceGroupDevices.device_id }).from(deviceGroupDevices).where(inArray(deviceGroupDevices.device_group_id, groupIds)))
    : [];
  const org = rows.find((r) => r.scope === "org");
  return new Map(
    list.map((ch) => {
      const own = rows.find((r) => r.scope === "charger" && r.targetId === ch.id);
      const groups = rows.filter((r) => r.scope === "group" && memberships.some((m) => m.g === r.targetId && m.d === ch.registryDeviceId)).sort((a, b) => Number(a.pricePerKwh) - Number(b.pricePerKwh));
      const p = own ?? groups[0] ?? org;
      return [ch.id, p ? { pricePerKwh: Number(p.pricePerKwh), currency: p.currency, scope: p.scope } : null] as const;
    }),
  );
}

async function names(ids: (string | null)[]) {
  const list = [...new Set(ids.filter((x): x is string => !!x))];
  if (!list.length) return new Map<string, { name: string; email: string }>();
  // Users are Better Auth data (not tenant rows): owner pool, only these ids.
  const rows = await ownerDb.select({ id: user.id, name: user.name, email: user.email }).from(user).where(inArray(user.id, list));
  return new Map(rows.map((r) => [r.id, { name: r.name, email: r.email }]));
}

const money = (v: string | number | null) => (v === null ? null : Math.round(Number(v) * 100) / 100);

export async function evOverview(c: Ctx) {
  const list = await db
    .select({ ch: chargers, model: devices.device_model, assetName: assets.asset_name })
    .from(chargers)
    .innerJoin(devices, eq(devices.id, chargers.registryDeviceId))
    .leftJoin(assets, eq(assets.id, devices.asset_id))
    .where(eq(chargers.organizationId, c.orgId))
    .orderBy(asc(chargers.name));
  const ids = list.map((r) => r.ch.id);
  const [conns, active, prices] = await Promise.all([
    ids.length ? db.select().from(connectors).where(inArray(connectors.chargerId, ids)) : [],
    ids.length ? db.select().from(sessions).where(and(inArray(sessions.chargerId, ids), eq(sessions.status, "active"))) : [],
    pricesFor(c.orgId, list.map((r) => r.ch)),
  ]);
  const who = c.canManage ? await names(active.map((s) => s.userId)) : new Map();
  const month = monthRange();
  const [mine] = await db
    .select({ n: sql<number>`count(*)::int`, wh: sql<number>`coalesce(sum(${sessions.energyWh}), 0)::float`, cost: sql<string | null>`sum(coalesce(${sessions.cost}, (${sessions.energyWh} / 1000.0)::numeric * ${sessions.pricePerKwh}))` })
    .from(sessions)
    .where(and(eq(sessions.organizationId, c.orgId), eq(sessions.userId, c.userId), gte(sessions.startedAt, month.start), lt(sessions.startedAt, month.end)));
  const [tag] = await db.select({ id: idTags.id }).from(idTags).where(and(eq(idTags.organizationId, c.orgId), eq(idTags.userId, c.userId), eq(idTags.kind, "app")));
  return {
    canManage: c.canManage,
    ocppUrl: c.canManage ? ocppUrl() : null,
    me: { hasTag: !!tag, month: { key: month.key, sessions: mine?.n ?? 0, energyKwh: (mine?.wh ?? 0) / 1000, cost: money(mine?.cost ?? null) } },
    chargers: list.map(({ ch, model, assetName }) => ({
      id: ch.id,
      name: ch.name,
      model,
      assetName,
      vendor: ch.vendor,
      firmware: ch.firmware,
      connected: !!ch.connectedAt,
      lastSeenAt: ch.lastSeenAt,
      price: prices.get(ch.id) ?? null,
      ...(c.canManage ? { chargePointId: ch.chargePointId, hasPassword: !!ch.passwordSha256, serialNumber: ch.serialNumber } : {}),
      connectors: conns.filter((x) => x.chargerId === ch.id && x.connectorId > 0).sort((a, b) => a.connectorId - b.connectorId).map((x) => ({ connectorId: x.connectorId, status: x.status, errorCode: x.errorCode, updatedAt: x.updatedAt })),
      fault: conns.find((x) => x.chargerId === ch.id && x.connectorId === 0 && x.status === "Faulted")?.errorCode ?? null,
      sessions: active
        .filter((s) => s.chargerId === ch.id)
        .map((s) => ({
          id: s.id,
          connectorId: s.connectorId,
          mine: s.userId === c.userId,
          user: c.canManage ? (who.get(s.userId ?? "")?.name ?? (s.userId ? null : s.idTag)) : null,
          startedAt: s.startedAt,
          energyKwh: s.energyWh / 1000,
          powerW: s.lastPowerW,
          lastMeterAt: s.lastMeterAt,
          cost: s.pricePerKwh === null ? null : money((s.energyWh / 1000) * Number(s.pricePerKwh)),
          currency: s.currency,
          authorized: s.authorized,
        })),
    })),
  };
}

export async function evSessions(c: Ctx, query: { month?: string; all?: string }) {
  const m = monthRange(query.month);
  const all = c.canManage && query.all === "1";
  const rows = await db
    .select({ s: sessions, charger: chargers.name })
    .from(sessions)
    .innerJoin(chargers, eq(chargers.id, sessions.chargerId))
    .where(and(eq(sessions.organizationId, c.orgId), gte(sessions.startedAt, m.start), lt(sessions.startedAt, m.end), all ? undefined : eq(sessions.userId, c.userId)))
    .orderBy(desc(sessions.startedAt))
    .limit(2000);
  const who = all ? await names(rows.map((r) => r.s.userId)) : new Map();
  return {
    month: m.key,
    sessions: rows.map(({ s, charger }) => ({
      id: s.id,
      charger,
      connectorId: s.connectorId,
      user: all ? (who.get(s.userId ?? "")?.name ?? null) : null,
      idTag: all && !s.userId ? s.idTag : null,
      status: s.status,
      startedAt: s.startedAt,
      stoppedAt: s.stoppedAt,
      energyKwh: s.energyWh / 1000,
      pricePerKwh: s.pricePerKwh === null ? null : Number(s.pricePerKwh),
      cost: money(s.cost ?? (s.pricePerKwh === null ? null : (s.energyWh / 1000) * Number(s.pricePerKwh))),
      currency: s.currency,
      stopReason: s.stopReason,
    })),
  };
}

export async function evStatement(c: Ctx, query: { month?: string; format?: string }) {
  const m = monthRange(query.month);
  const where = and(eq(sessions.organizationId, c.orgId), gte(sessions.startedAt, m.start), lt(sessions.startedAt, m.end), c.canManage ? undefined : eq(sessions.userId, c.userId));
  const costExpr = sql<string | null>`sum(coalesce(${sessions.cost}, (${sessions.energyWh} / 1000.0)::numeric * ${sessions.pricePerKwh}))`;
  const [byUser, byCharger] = await Promise.all([
    db.select({ userId: sessions.userId, idTag: sql<string>`min(${sessions.idTag})`, n: sql<number>`count(*)::int`, wh: sql<number>`sum(${sessions.energyWh})::float`, cost: costExpr, currency: sql<string>`min(${sessions.currency})` }).from(sessions).where(where).groupBy(sessions.userId),
    db.select({ charger: chargers.name, n: sql<number>`count(*)::int`, wh: sql<number>`sum(${sessions.energyWh})::float`, cost: costExpr }).from(sessions).innerJoin(chargers, eq(chargers.id, sessions.chargerId)).where(where).groupBy(chargers.name),
  ]);
  const who = await names(byUser.map((r) => r.userId));
  const users = byUser
    .map((r) => ({ user: r.userId ? (who.get(r.userId)?.name ?? "?") : null, email: r.userId ? (who.get(r.userId)?.email ?? null) : null, unknownTag: r.userId ? null : r.idTag, sessions: r.n, energyKwh: (r.wh ?? 0) / 1000, cost: money(r.cost), currency: r.currency }))
    .sort((a, b) => b.energyKwh - a.energyKwh);
  const perCharger = byCharger.map((r) => ({ charger: r.charger, sessions: r.n, energyKwh: (r.wh ?? 0) / 1000, cost: money(r.cost) })).sort((a, b) => b.energyKwh - a.energyKwh);
  if (query.format === "csv") {
    const esc = (v: unknown) => (v === null || v === undefined ? "" : /[",\n;]/.test(String(v)) ? `"${String(v).replaceAll('"', '""')}"` : String(v));
    const lines = [["month", "user", "email", "sessions", "energy_kwh", "cost", "currency"].join(","), ...users.map((u) => [m.key, u.user ?? `tag ${u.unknownTag}`, u.email, u.sessions, u.energyKwh.toFixed(3), u.cost?.toFixed(2) ?? "", u.currency].map(esc).join(","))];
    return new Response(lines.join("\n") + "\n", { headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="ev-statement-${m.key}.csv"`, "Cache-Control": "no-store" } });
  }
  return { month: m.key, all: c.canManage, users, chargers: perCharger };
}

export const evRoutes = new Elysia()
  .get(
    "/api/orgs/:org/ev",
    async ({ request, set, params }) => {
      const c = await ctxOf(request, set, params.org);
      if ("error" in c) return c;
      return evOverview(c);
    },
    { params: t.Object({ org: t.String() }), detail: { summary: "EV chargers, live sessions and my month", tags: ["ev"] } },
  )
  .post(
    "/api/orgs/:org/ev/chargers/:id/start",
    async ({ request, set, params, body }) => {
      const c = await ctxOf(request, set, params.org);
      if ("error" in c) return c;
      const ch = await chargerOf(c, params.id);
      if (!ch) return fail(set, 404, "charger not found");
      if (!ch.connectedAt) return fail(set, 409, "the charger isn't connected");
      // My app tag: created the first time I charge.
      let [tag] = await db.select().from(idTags).where(and(eq(idTags.organizationId, c.orgId), eq(idTags.userId, c.userId), eq(idTags.kind, "app")));
      if (!tag) [tag] = await db.insert(idTags).values({ organizationId: c.orgId, userId: c.userId, kind: "app", idTag: newAppTag(), label: "zc8 app" }).returning();
      if (!tag!.enabled) return fail(set, 403, "your charging tag is disabled: ask a manager");
      const r = await command(ch, "RemoteStartTransaction", { connectorId: body.connectorId, idTag: tag!.idTag });
      if (!r.ok) return fail(set, 502, r.error ?? "the charger refused");
      const status = String(r.payload?.status ?? "");
      if (status !== "Accepted") return fail(set, 409, `the charger answered ${status || "nothing"}: plug the cable in and try again`);
      return { ok: true };
    },
    { params: t.Object({ org: t.String(), id: t.String({ format: "uuid" }) }), body: t.Object({ connectorId: t.Integer({ minimum: 1, maximum: 16 }) }), detail: { summary: "Start charging (as me)", tags: ["ev"] } },
  )
  .post(
    "/api/orgs/:org/ev/sessions/:id/stop",
    async ({ request, set, params }) => {
      const c = await ctxOf(request, set, params.org);
      if ("error" in c) return c;
      const [s] = await db.select().from(sessions).where(and(eq(sessions.id, params.id), eq(sessions.organizationId, c.orgId)));
      if (!s || s.status !== "active") return fail(set, 404, "no such charging session in progress");
      if (s.userId !== c.userId && !c.canManage) return fail(set, 403, "you can stop your own charging only");
      const ch = await chargerOf(c, s.chargerId);
      if (!ch) return fail(set, 404, "charger not found");
      const r = await command(ch, "RemoteStopTransaction", { transactionId: s.transactionId });
      if (!r.ok) return fail(set, 502, r.error ?? "the charger refused");
      if (r.payload?.status !== "Accepted") return fail(set, 409, `the charger answered ${String(r.payload?.status ?? "nothing")}`);
      return { ok: true };
    },
    { params: t.Object({ org: t.String(), id: t.String({ format: "uuid" }) }), detail: { summary: "Stop a charging session", tags: ["ev"] } },
  )
  .get(
    "/api/orgs/:org/ev/sessions",
    async ({ request, set, params, query }) => {
      const c = await ctxOf(request, set, params.org);
      if ("error" in c) return c;
      return evSessions(c, query);
    },
    { params: t.Object({ org: t.String() }), query: t.Object({ month: t.Optional(t.String()), all: t.Optional(t.String()) }), detail: { summary: "Charging sessions of a month", tags: ["ev"] } },
  )
  .get(
    "/api/orgs/:org/ev/statement",
    async ({ request, set, params, query }) => {
      const c = await ctxOf(request, set, params.org);
      if ("error" in c) return c;
      return evStatement(c, query);
    },
    { params: t.Object({ org: t.String() }), query: t.Object({ month: t.Optional(t.String()), format: t.Optional(t.String()) }), detail: { summary: "Monthly statement: energy and cost per user and charger", tags: ["ev"] } },
  )
  // ---------------------------------------------------------------- managers
  .post(
    "/api/orgs/:org/ev/chargers",
    async ({ request, set, params, body }) => {
      const c = await ctxOf(request, set, params.org);
      if ("error" in c) return c;
      if (!c.canManage) return fail(set, 403, "managers only");
      if (!isChargerModel(body.model)) return fail(set, 400, `model must be one of ${CHARGER_MODELS.join(", ")}`);
      const over = await checkLimit(c.orgId, "devices");
      if (over) return fail(set, 402, over);
      const password = newSecret();
      try {
        const row = await db.transaction(async (tx) => {
          // D88: the one way in
          const dev = await registerDevice(tx, { orgId: c.orgId, model: body.model, via: "ev", createdBy: c.userId, serial: body.chargePointId, assetId: body.assetId ?? null, visibility: "org", catalogSensors: false, skipLimit: true });
          const [ch] = await tx
            .insert(chargers)
            .values({ organizationId: c.orgId, registryDeviceId: dev!.id, name: body.name, chargePointId: body.chargePointId, passwordSha256: sha(password), passwordCreatedAt: new Date() })
            .returning();
          return ch!;
        });
        set.status = 201;
        return { id: row.id, chargePointId: row.chargePointId, password, url: ocppUrl() };
      } catch (err) {
        if (pgCode(err) === "23505") return fail(set, 409, "that charge point id is already in use");
        if (pgCode(err) === "23503") return fail(set, 400, "unknown asset");
        throw err;
      }
    },
    {
      params: t.Object({ org: t.String() }),
      body: t.Object({ model: t.String(), name: t.String({ minLength: 1, maxLength: 80 }), chargePointId: t.String({ minLength: 1, maxLength: 48, pattern: "^[A-Za-z0-9._:-]+$" }), assetId: t.Optional(t.Nullable(t.String({ format: "uuid" }))) }),
      detail: { summary: "Add a charger (registry device + OCPP login)", tags: ["ev"] },
    },
  )
  .post(
    "/api/orgs/:org/ev/chargers/:id/password",
    async ({ request, set, params }) => {
      const c = await ctxOf(request, set, params.org);
      if ("error" in c) return c;
      if (!c.canManage) return fail(set, 403, "managers only");
      const ch = await chargerOf(c, params.id);
      if (!ch) return fail(set, 404, "charger not found");
      const password = newSecret();
      await db.update(chargers).set({ passwordSha256: sha(password), passwordCreatedAt: new Date() }).where(eq(chargers.id, ch.id));
      return { chargePointId: ch.chargePointId, password, url: ocppUrl() };
    },
    { params: t.Object({ org: t.String(), id: t.String({ format: "uuid" }) }), detail: { summary: "New OCPP password for a charger (shown once)", tags: ["ev"] } },
  )
  .delete(
    "/api/orgs/:org/ev/chargers/:id",
    async ({ request, set, params }) => {
      const c = await ctxOf(request, set, params.org);
      if ("error" in c) return c;
      if (!c.canManage) return fail(set, 403, "managers only");
      const ch = await chargerOf(c, params.id);
      if (!ch) return fail(set, 404, "charger not found");
      // The registry device goes too (its readings stay in InfluxDB); sessions go with the charger.
      await db.delete(devices).where(and(eq(devices.id, ch.registryDeviceId), eq(devices.organization_id, c.orgId)));
      return { ok: true };
    },
    { params: t.Object({ org: t.String(), id: t.String({ format: "uuid" }) }), detail: { summary: "Remove a charger", tags: ["ev"] } },
  )
  .post(
    "/api/orgs/:org/ev/chargers/:id/command",
    async ({ request, set, params, body }) => {
      const c = await ctxOf(request, set, params.org);
      if ("error" in c) return c;
      if (!c.canManage) return fail(set, 403, "managers only");
      const ch = await chargerOf(c, params.id);
      if (!ch) return fail(set, 404, "charger not found");
      const r = await command(ch, body.action, body.payload ?? {});
      if (!r.ok) return fail(set, 502, r.error ?? "the charger refused");
      return { ok: true, answer: r.payload ?? null };
    },
    {
      params: t.Object({ org: t.String(), id: t.String({ format: "uuid" }) }),
      body: t.Object({ action: oneOf(["Reset", "UnlockConnector", "TriggerMessage"] as const), payload: t.Optional(t.Record(t.String(), t.Unknown())) }),
      detail: { summary: "Send a maintenance command to a charger", tags: ["ev"] },
    },
  )
  .get(
    "/api/orgs/:org/ev/admin",
    async ({ request, set, params }) => {
      const c = await ctxOf(request, set, params.org);
      if ("error" in c) return c;
      if (!c.canManage) return fail(set, 403, "managers only");
      const [tr, tags, members, groups] = await Promise.all([
        db.select().from(tariffs).where(eq(tariffs.organizationId, c.orgId)),
        db.select().from(idTags).where(eq(idTags.organizationId, c.orgId)).orderBy(asc(idTags.createdAt)),
        // Org members for the RFID card picker (Better Auth data: owner pool, this org only).
        ownerDb.select({ id: user.id, name: user.name, email: user.email }).from(member).innerJoin(user, eq(user.id, member.userId)).where(eq(member.organizationId, c.orgId)).orderBy(asc(user.name)),
        visibleGroups(c.orgId, { userId: c.userId, role: "admin" }),
      ]);
      const who = new Map(members.map((m) => [m.id, m.name]));
      const [cfg] = await db.select({ config: orgApps.config }).from(orgApps).where(and(eq(orgApps.organizationId, c.orgId), eq(orgApps.appSlug, "ev")));
      // Meters that can tell the site's power (power_p_total), for smart charging.
      const meters = await db
        .selectDistinct({ id: devices.id, model: devices.device_model, serial: devices.serial_number, devEui: devices.dev_eui, asset: assets.asset_name })
        .from(devices)
        .innerJoin(sensors, and(eq(sensors.device_id, devices.id), eq(sensors.sensor_type, "power_p_total")))
        .leftJoin(assets, eq(assets.id, devices.asset_id))
        .leftJoin(chargers, eq(chargers.registryDeviceId, devices.id))
        .where(and(eq(devices.organization_id, c.orgId), sql`${chargers.id} is null`));
      return {
        smart: smartSettings(cfg?.config),
        meters: meters.map((m) => ({ id: m.id, label: `${m.asset ? `${m.asset} · ` : ""}${m.model.toUpperCase()} ${m.serial ?? m.devEui ?? m.id.slice(-6)}` })).sort((a, b) => a.label.localeCompare(b.label)),
        tariffs: tr.map((r) => ({ id: r.id, scope: r.scope, targetId: r.targetId, pricePerKwh: Number(r.pricePerKwh), currency: r.currency })),
        tags: tags.map((r) => ({ id: r.id, idTag: r.kind === "rfid" ? r.idTag : null, kind: r.kind, label: r.label, userId: r.userId, user: r.userId ? (who.get(r.userId) ?? null) : null, enabled: r.enabled })),
        members,
        groups: groups.filter((g) => g.kind === "device"),
      };
    },
    { params: t.Object({ org: t.String() }), detail: { summary: "EV prices, tags and pickers (managers)", tags: ["ev"] } },
  )
  .put(
    "/api/orgs/:org/ev/smart",
    async ({ request, set, params, body }) => {
      const c = await ctxOf(request, set, params.org);
      if ("error" in c) return c;
      if (!c.canManage) return fail(set, 403, "managers only");
      if (body.meterDeviceId) {
        const [d] = await db.select({ id: devices.id }).from(devices).where(and(eq(devices.id, body.meterDeviceId), eq(devices.organization_id, c.orgId)));
        if (!d) return fail(set, 400, "unknown meter");
      }
      if (body.minKw > body.maxKw) return fail(set, 400, "the minimum can't exceed the maximum");
      const smart = { ...SMART_DEFAULTS, ...body };
      const res = await db
        .update(orgApps)
        .set({ config: sql`${orgApps.config} || ${JSON.stringify({ smartCharging: smart })}::jsonb` })
        .where(and(eq(orgApps.organizationId, c.orgId), eq(orgApps.appSlug, "ev")))
        .returning({ app: orgApps.appSlug });
      if (!res.length) return fail(set, 409, "xEV Charging isn't installed");
      return { ok: true, smart };
    },
    {
      params: t.Object({ org: t.String() }),
      body: t.Object({
        enabled: t.Boolean(),
        siteLimitKw: t.Number({ minimum: 0, maximum: 100_000 }),
        meterDeviceId: t.Nullable(t.String({ format: "uuid" })),
        minKw: t.Number({ minimum: 0, maximum: 350 }),
        maxKw: t.Number({ minimum: 0.1, maximum: 350 }),
        phases: t.Union([t.Literal(1), t.Literal(3)]),
        voltage: t.Number({ minimum: 100, maximum: 480 }),
      }),
      detail: { summary: "Smart charging settings (site power limit)", tags: ["ev"] },
    },
  )
  .patch(
    "/api/orgs/:org/ev/chargers/:id",
    async ({ request, set, params, body }) => {
      const c = await ctxOf(request, set, params.org);
      if ("error" in c) return c;
      if (!c.canManage) return fail(set, 403, "managers only");
      const ch = await chargerOf(c, params.id);
      if (!ch) return fail(set, 404, "charger not found");
      await db.update(chargers).set(body).where(eq(chargers.id, ch.id));
      // Out of smart charging: lift the limits it set on running sessions.
      if (body.smartCharging === false) {
        const running = await db.select().from(sessions).where(and(eq(sessions.chargerId, ch.id), eq(sessions.status, "active")));
        for (const s of running) {
          if (s.limitW === null) continue;
          await command(ch, "ClearChargingProfile", { id: 9000 + s.connectorId });
          await db.update(sessions).set({ limitW: null, limitSentAt: null }).where(eq(sessions.id, s.id));
        }
      }
      return { ok: true };
    },
    { params: t.Object({ org: t.String(), id: t.String({ format: "uuid" }) }), body: t.Object({ name: t.Optional(t.String({ minLength: 1, maxLength: 80 })), smartCharging: t.Optional(t.Boolean()) }), detail: { summary: "Rename a charger / take it in or out of smart charging", tags: ["ev"] } },
  )
  .put(
    "/api/orgs/:org/ev/tariffs",
    async ({ request, set, params, body }) => {
      const c = await ctxOf(request, set, params.org);
      if ("error" in c) return c;
      if (!c.canManage) return fail(set, 403, "managers only");
      const targetId = body.scope === "org" ? null : (body.targetId ?? null);
      if (body.scope !== "org" && !targetId) return fail(set, 400, "pick the charger or group");
      if (body.scope === "charger" && !(await chargerOf(c, targetId!))) return fail(set, 400, "unknown charger");
      if (body.scope === "group" && !(await visibleGroups(c.orgId, { userId: c.userId, role: "admin" })).some((g) => g.id === targetId)) return fail(set, 400, "unknown group");
      const [existing] = await db
        .select({ id: tariffs.id })
        .from(tariffs)
        .where(and(eq(tariffs.organizationId, c.orgId), eq(tariffs.scope, body.scope), targetId ? eq(tariffs.targetId, targetId) : sql`${tariffs.targetId} is null`));
      const values = { pricePerKwh: body.pricePerKwh.toFixed(4), currency: body.currency ?? "BRL", updatedAt: new Date() };
      if (existing) await db.update(tariffs).set(values).where(eq(tariffs.id, existing.id));
      else await db.insert(tariffs).values({ organizationId: c.orgId, scope: body.scope, targetId, ...values });
      return { ok: true };
    },
    {
      params: t.Object({ org: t.String() }),
      body: t.Object({ scope: oneOf(TARIFF_SCOPES), targetId: t.Optional(t.Nullable(t.String({ format: "uuid" }))), pricePerKwh: t.Number({ minimum: 0, maximum: 1000 }), currency: t.Optional(t.String({ minLength: 3, maxLength: 3 })) }),
      detail: { summary: "Set a price per kWh (org default, a device group or a charger)", tags: ["ev"] },
    },
  )
  .delete(
    "/api/orgs/:org/ev/tariffs/:id",
    async ({ request, set, params }) => {
      const c = await ctxOf(request, set, params.org);
      if ("error" in c) return c;
      if (!c.canManage) return fail(set, 403, "managers only");
      await db.delete(tariffs).where(and(eq(tariffs.id, params.id), eq(tariffs.organizationId, c.orgId)));
      return { ok: true };
    },
    { params: t.Object({ org: t.String(), id: t.String({ format: "uuid" }) }), detail: { summary: "Remove a price", tags: ["ev"] } },
  )
  .post(
    "/api/orgs/:org/ev/tags",
    async ({ request, set, params, body }) => {
      const c = await ctxOf(request, set, params.org);
      if ("error" in c) return c;
      if (!c.canManage) return fail(set, 403, "managers only");
      const [m] = await ownerDb.select({ id: member.userId }).from(member).where(and(eq(member.organizationId, c.orgId), eq(member.userId, body.userId)));
      if (!m) return fail(set, 400, "that person isn't a member of this organization");
      try {
        await db.insert(idTags).values({ organizationId: c.orgId, idTag: body.idTag.trim().toUpperCase(), userId: body.userId, kind: "rfid", label: body.label ?? null });
      } catch (err) {
        if (pgCode(err) === "23505") return fail(set, 409, "that card is already registered");
        throw err;
      }
      set.status = 201;
      return { ok: true };
    },
    { params: t.Object({ org: t.String() }), body: t.Object({ idTag: t.String({ minLength: 1, maxLength: 20, pattern: "^[A-Za-z0-9]+$" }), userId: t.String({ format: "uuid" }), label: t.Optional(t.String({ maxLength: 60 })) }), detail: { summary: "Register an RFID card for a member", tags: ["ev"] } },
  )
  .patch(
    "/api/orgs/:org/ev/tags/:id",
    async ({ request, set, params, body }) => {
      const c = await ctxOf(request, set, params.org);
      if ("error" in c) return c;
      if (!c.canManage) return fail(set, 403, "managers only");
      const [row] = await db.update(idTags).set(body).where(and(eq(idTags.id, params.id), eq(idTags.organizationId, c.orgId))).returning({ id: idTags.id });
      if (!row) return fail(set, 404, "tag not found");
      return { ok: true };
    },
    { params: t.Object({ org: t.String(), id: t.String({ format: "uuid" }) }), body: t.Object({ enabled: t.Optional(t.Boolean()), label: t.Optional(t.Nullable(t.String({ maxLength: 60 }))) }), detail: { summary: "Enable/disable or rename a tag", tags: ["ev"] } },
  )
  .delete(
    "/api/orgs/:org/ev/tags/:id",
    async ({ request, set, params }) => {
      const c = await ctxOf(request, set, params.org);
      if ("error" in c) return c;
      if (!c.canManage) return fail(set, 403, "managers only");
      await db.delete(idTags).where(and(eq(idTags.id, params.id), eq(idTags.organizationId, c.orgId)));
      return { ok: true };
    },
    { params: t.Object({ org: t.String(), id: t.String({ format: "uuid" }) }), detail: { summary: "Remove a tag", tags: ["ev"] } },
  );
