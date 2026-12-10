// Storage routes (D79 step 4; apps/docs/src/content/docs/engineering/influxdb.md 3.3): where each class of an
// org's (or one team's) data lives, from a date on. Append-only: a move is a new row with a later
// valid_from; reads spanning it read each period from its own home (src/influx/homes.ts). In shadow
// mode until step 5: the readers only compare (zc8_storage_shadow_total, "[storage-shadow]" log lines).
//
//   GET    /api/orgs/:org/storage                  classes, teams, the org's InfluxDB services, every route
//   POST   /api/orgs/:org/storage/routes           { teamId?, dataClass, serviceId (null = install default), validFrom?, note? }
//   DELETE /api/orgs/:org/storage/routes/:id       admins: any; team leads: their team's, not yet in effect
//   PATCH  /api/orgs/:org/storage/settings         { teamLeads: boolean }  admins: may team leads route their team?
//
// Who: org owners/admins for everything (and may back-date, e.g. to declare where old history lives);
// team leads for their own team, from now on, unless the org locked it (settings.org storage.teamRoutes).
import { Elysia, t } from "elysia";
import { and, asc, eq, inArray } from "drizzle-orm";
import { DATA_CLASS_CODES } from "@zc8/types";
import { ownerDb } from "../db/client";
import { teamMember } from "../db/auth/schema";
import { projects } from "../db/projects/schema";
import { inputInfluxdb3Config, outputInfluxdb3Config, services, storageRoutes } from "../db/transport/schema";
import { requireOrgMember } from "../access/org-admin";
import { orgSetting, saveOrgSetting } from "../settings/store";
import { oneOf } from "../lib/one-of";
import { invalidateRoutes, placeOf, targetOf } from "../influx/homes";

type Set = { status?: number | string };
const fail = (set: Set, status: number, error: string) => ((set.status = status), { error });
const LOCK_KEY = "storage.teamRoutes";
const INFLUX_TYPES = ["input.influxdb3", "output.influxdb3"] as const;

type Who = { org: { id: string; slug: string }; userId: string; admin: boolean; leadTeams: string[]; locked: boolean };

async function who(request: Request, set: Set, org: string): Promise<Who | { error: string }> {
  const ctx = await requireOrgMember(request, set, org);
  if ("error" in ctx && ctx.error) return { error: ctx.error };
  if (!("org" in ctx) || !ctx.org) return { error: "not found" };
  const admin = ctx.isPlatformAdmin || ctx.role === "owner" || ctx.role === "admin";
  const lead = await ownerDb
    .select({ teamId: teamMember.teamId })
    .from(teamMember)
    .innerJoin(projects, eq(projects.id, teamMember.teamId))
    .where(and(eq(teamMember.userId, ctx.userId), eq(teamMember.role, "lead"), eq(projects.organizationId, ctx.org.id)));
  const locked = (await orgSetting(ctx.org.id, LOCK_KEY)) === "locked";
  const leadTeams = locked ? [] : lead.map((l) => l.teamId);
  if (!admin && !leadTeams.length) return fail(set, 404, "not found");
  return { org: ctx.org, userId: ctx.userId, admin, leadTeams, locked };
}

export const storageRoutesApi = new Elysia()
  .get("/api/orgs/:org/storage", async ({ request, set, params }) => {
    const w = await who(request, set, params.org);
    if ("error" in w) return w;
    const [teams, svcs, routes] = await Promise.all([
      ownerDb.select({ id: projects.id, slug: projects.slug, name: projects.displayName }).from(projects).where(eq(projects.organizationId, w.org.id)).orderBy(asc(projects.slug)),
      ownerDb
        .select({ id: services.id, name: services.name, type: services.service_type, active: services.is_active })
        .from(services)
        .where(and(eq(services.organization_id, w.org.id), inArray(services.service_type, [...INFLUX_TYPES]))),
      ownerDb.select().from(storageRoutes).where(eq(storageRoutes.organization_id, w.org.id)).orderBy(asc(storageRoutes.valid_from)),
    ]);
    // where each service (and the install default) is -- never a token
    const places = new Map<string, string>();
    for (const s of svcs) places.set(s.id, placeOf(await targetOf(s.id, w.org.slug).catch(() => null)));
    const linked = new Map<string, string | null>();
    for (const cfg of [outputInfluxdb3Config, inputInfluxdb3Config]) {
      const rows = await ownerDb.select({ id: cfg.service_id, instance: cfg.instance_id }).from(cfg).where(inArray(cfg.service_id, svcs.map((s) => s.id).concat("00000000-0000-0000-0000-000000000000")));
      for (const r of rows) linked.set(r.id, r.instance);
    }
    return {
      classes: DATA_CLASS_CODES,
      admin: w.admin,
      locked: w.locked,
      leadTeams: w.leadTeams,
      teams: teams.map((tm) => ({ id: tm.id, slug: tm.slug, name: tm.name?.pt ?? tm.name?.en ?? tm.slug })),
      defaultPlace: placeOf(await targetOf(null, w.org.slug).catch(() => null)),
      services: svcs.map((s) => ({ ...s, place: places.get(s.id) ?? "(none)", linked: !!linked.get(s.id) })),
      routes: routes.map((r) => ({ id: r.id, teamId: r.team_id, dataClass: r.data_class, serviceId: r.service_id, validFrom: r.valid_from, note: r.note })),
      now: new Date(),
    };
  })
  .post(
    "/api/orgs/:org/storage/routes",
    async ({ request, set, params, body }) => {
      const w = await who(request, set, params.org);
      if ("error" in w) return w;
      const teamId = body.teamId ?? null;
      if (!w.admin && (!teamId || !w.leadTeams.includes(teamId))) return fail(set, 403, w.locked ? "the organization's admins choose where data is stored" : "team leads route only their own team's data");
      const validFrom = body.validFrom ? new Date(body.validFrom) : new Date();
      if (Number.isNaN(validFrom.getTime())) return fail(set, 400, "validFrom must be a date");
      if (!w.admin && validFrom.getTime() < Date.now() - 60_000) return fail(set, 403, "only admins may change where past data is read from");
      if (body.serviceId) {
        const [s] = await ownerDb.select({ type: services.service_type }).from(services).where(and(eq(services.id, body.serviceId), eq(services.organization_id, w.org.id)));
        if (!s || !(INFLUX_TYPES as readonly string[]).includes(s.type)) return fail(set, 400, "pick one of the organization's InfluxDB services");
      }
      try {
        const [row] = await ownerDb
          .insert(storageRoutes)
          .values({ organization_id: w.org.id, team_id: teamId, data_class: body.dataClass, service_id: body.serviceId ?? null, valid_from: validFrom, note: body.note ?? null, created_by: w.userId })
          .returning({ id: storageRoutes.id });
        invalidateRoutes(w.org.id);
        return { id: row!.id };
      } catch (err) {
        const code = (err as { cause?: { errno?: string } }).cause?.errno;
        if (code === "23505") return fail(set, 409, "there is already a route for that class starting at that instant");
        if (code === "23503") return fail(set, 400, "unknown team or service");
        throw err;
      }
    },
    {
      body: t.Object({
        teamId: t.Optional(t.Nullable(t.String({ format: "uuid" }))),
        dataClass: oneOf(DATA_CLASS_CODES),
        serviceId: t.Nullable(t.String({ format: "uuid" })),
        validFrom: t.Optional(t.String({ maxLength: 40 })),
        note: t.Optional(t.Nullable(t.String({ maxLength: 300 }))),
      }),
    },
  )
  .delete("/api/orgs/:org/storage/routes/:id", async ({ request, set, params }) => {
    const w = await who(request, set, params.org);
    if ("error" in w) return w;
    const [r] = await ownerDb.select().from(storageRoutes).where(and(eq(storageRoutes.id, params.id), eq(storageRoutes.organization_id, w.org.id)));
    if (!r) return fail(set, 404, "not found");
    if (!w.admin && (!r.team_id || !w.leadTeams.includes(r.team_id) || r.valid_from.getTime() <= Date.now()))
      return fail(set, 403, "team leads may cancel only their team's routes that haven't started yet");
    await ownerDb.delete(storageRoutes).where(eq(storageRoutes.id, r.id));
    invalidateRoutes(w.org.id);
    return { ok: true };
  })
  .patch(
    "/api/orgs/:org/storage/settings",
    async ({ request, set, params, body }) => {
      const w = await who(request, set, params.org);
      if ("error" in w) return w;
      if (!w.admin) return fail(set, 403, "admins only");
      await saveOrgSetting(w.org.id, LOCK_KEY, body.teamLeads ? null : "locked", w.userId);
      return { ok: true };
    },
    { body: t.Object({ teamLeads: t.Boolean() }) },
  );
