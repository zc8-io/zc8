// InfluxDB 3 instances (D79 step 1; apps/docs/src/content/docs/engineering/influxdb.md): servers zc8 lists,
// creates and deletes databases on, with their admin token. Two levels, like ZCTV agents:
//   org owners/admins     /api/orgs/:org/influx/instances   the org's own instances (manage) + the platform
//                                                           instances' databases assigned to the org (read)
//   platform admins       /api/platform/influx/instances    platform instances (manage) + every org's (read)
//
//   GET    {base}                                  instances, each with its live databases
//   POST   {base}                                  { name, url, token?, manage? }  (tested before it's saved)
//   PATCH  {base}/:id                              { name?, url?, token?, manage? }
//   DELETE {base}/:id                              forget the instance (its databases stay on the server)
//   POST   {base}/:id/test                         reachable? token accepted? version
//   POST   {base}/:id/databases                    { name, retention?, dataClass?, role? (, org? platform) }
//   POST   {base}/:id/layout                       { dataClass, mainRetention?, auditRetention? }: "{class}" + "audit_{class}"
//                                                  (retention: DATA_CLASSES' defaults unless given; "" = forever)
//   PATCH  {base}/:id/databases/:name              { dataClass?, role? (, org? platform) }  zc8's labels only
//   DELETE {base}/:id/databases/:name              { confirm: name }; refused while an active service uses it
//
// Core has only admin tokens: whoever holds one controls every database on that server -- so a platform
// instance is managed by platform admins only, and an org sees just the databases assigned to it.
// Tokens are stored encrypted (D4) and never returned. "manage: false" makes zc8 read-only on a server.
import { Elysia, t } from "elysia";
import { and, eq, inArray, isNull, or } from "drizzle-orm";
import { DATA_CLASSES, DATA_CLASS_CODES, INFLUX_DB_NAME, INFLUX_DB_ROLES, INFLUX_RETENTION, influxDbName, type DataClass } from "@zc8/types";
import { ownerDb } from "../db/client";
import { organization } from "../db/auth/schema";
import { influxDatabases, influxInstances, inputInfluxdb3Config, outputInfluxdb3Config, services, type InfluxInstance } from "../db/transport/schema";
import { requireOrgAdmin } from "../access/org-admin";
import { requirePlatformAdmin } from "./platform";
import { decryptSecret, encryptSecret } from "../lib/secrets";
import { createDatabase, deleteDatabase, InfluxError, listDatabases, listTables, normalizeUrl, ping, retentionLabel, type InfluxTarget } from "../influx/client";
import { oneOf } from "../lib/one-of";
import { servicesOn, syncLinkedServices } from "../influx/link";

type Set = { status?: number | string };
export type InfluxScope = { orgId: string | null; userId: string | null; platform: boolean };
type Scope = InfluxScope;

const fail = (set: Set, status: number, error: string) => ((set.status = status), { error });

const target = (i: InfluxInstance): InfluxTarget => ({ url: i.url, token: i.token ? decryptSecret(i.token) : null });

// Record the outcome of talking to an instance (shown in the list; SRE reads it too).
async function check(i: InfluxInstance) {
  try {
    const { product, version } = await ping(target(i));
    await ownerDb.update(influxInstances).set({ checked_at: new Date(), ok: true, version: `${product} ${version}`, error: null }).where(eq(influxInstances.id, i.id));
    return { ok: true as const, version: `${product} ${version}` };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    await ownerDb.update(influxInstances).set({ checked_at: new Date(), ok: false, error }).where(eq(influxInstances.id, i.id));
    return { ok: false as const, error };
  }
}

// Which instances this scope sees, and whether it may change them.
async function visible(s: Scope) {
  const rows = s.platform
    ? await ownerDb.select().from(influxInstances)
    : await ownerDb
        .select()
        .from(influxInstances)
        .where(
          or(
            eq(influxInstances.organization_id, s.orgId!),
            // a platform instance shows up once one of its databases is assigned to this org
            and(isNull(influxInstances.organization_id), inArray(influxInstances.id, ownerDb.select({ id: influxDatabases.instance_id }).from(influxDatabases).where(eq(influxDatabases.organization_id, s.orgId!)))),
          ),
        );
  return rows.map((i) => ({ i, editable: s.platform ? i.organization_id === null : i.organization_id === s.orgId }));
}

async function one(s: Scope, set: Set, id: string, needEdit = true) {
  const v = (await visible(s)).find((x) => x.i.id === id);
  if (!v) return fail(set, 404, "not found");
  if (needEdit && !v.editable) return fail(set, 403, s.platform ? "an organization's own instance is managed by that organization" : "a platform instance is managed by the platform admins");
  return v;
}

// Active InfluxDB services (Integrations > Services) linked to this server, or pointing at it by hand,
// that use this database.
export const servicesUsing = (i: InfluxInstance, database: string) => servicesOn(i.id, database);

// Services linked to the server (instance_id), active or not -- they block removing it (FK restrict).
async function linkedNames(instanceId: string) {
  const out: string[] = [];
  for (const cfg of [outputInfluxdb3Config, inputInfluxdb3Config]) {
    const rows = await ownerDb.select({ name: services.name }).from(cfg).innerJoin(services, eq(services.id, cfg.service_id)).where(eq(cfg.instance_id, instanceId));
    out.push(...rows.map((r) => r.name));
  }
  return out;
}

async function orgIdOf(slug: string | null | undefined) {
  if (!slug) return null;
  const [o] = await ownerDb.select({ id: organization.id }).from(organization).where(eq(organization.slug, slug.toLowerCase()));
  return o?.id ?? undefined;
}

async function view(s: Scope, i: InfluxInstance, editable: boolean, slugs: Map<string, string>) {
  const labels = await ownerDb.select().from(influxDatabases).where(eq(influxDatabases.instance_id, i.id));
  const byName = new Map(labels.map((l) => [l.name, l]));
  let databases: unknown[] = [];
  let error: string | null = null;
  try {
    const t0 = target(i);
    const live = (await listDatabases(t0)).filter((d) => !d.deleted && d.name !== "_internal");
    const shown = editable ? live : live.filter((d) => byName.get(d.name)?.organization_id === s.orgId || s.platform);
    databases = await Promise.all(
      shown.map(async (d) => {
        const l = byName.get(d.name);
        const tables = await listTables(t0, d.name).catch(() => null);
        return {
          name: d.name,
          retention: retentionLabel(d.retentionNs),
          tables,
          dataClass: l?.data_class ?? null,
          role: l?.role ?? null,
          org: l?.organization_id ? (slugs.get(l.organization_id) ?? null) : null,
          createdByZc8: l?.created_by_zc8 ?? false,
        };
      }),
    );
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  return {
    id: i.id,
    name: i.name,
    flavor: i.flavor,
    org: i.organization_id ? (slugs.get(i.organization_id) ?? null) : null,
    shared: i.organization_id === null,
    editable,
    // an org viewing a platform instance doesn't see where it runs
    url: editable || s.platform ? i.url : null,
    hasToken: !!i.token,
    manage: i.manage,
    ok: error ? false : i.ok,
    version: i.version,
    checkedAt: i.checked_at,
    error: error ?? i.error,
    databases,
  };
}

const retentionOk = (r: string | null | undefined) => !r || INFLUX_RETENTION.test(r);

// Exported for tests (a guard that returns a scope without a session).
export function influxRoutesFor(base: string, guard: (request: Request, set: Set, params: Record<string, string>) => Promise<Scope | { error: string }>) {
  return new Elysia()
    .get(base, async ({ request, set, params }) => {
      const s = await guard(request, set, params as Record<string, string>);
      if ("error" in s) return s;
      const orgs = await ownerDb.select({ id: organization.id, slug: organization.slug }).from(organization);
      const slugs = new Map(orgs.map((o) => [o.id, o.slug]));
      const list = await visible(s);
      return {
        instances: await Promise.all(list.map(({ i, editable }) => view(s, i, editable, slugs))),
        classes: DATA_CLASSES,
        orgs: s.platform ? orgs.map((o) => o.slug).sort() : undefined,
      };
    })
    .post(
      base,
      async ({ request, set, params, body }) => {
        const s = await guard(request, set, params as Record<string, string>);
        if ("error" in s) return s;
        const url = normalizeUrl(body.url);
        if (!url) return fail(set, 400, "the address must be http(s)://host:port, with no path");
        try {
          await ping({ url, token: body.token || null });
        } catch (err) {
          return fail(set, 400, `not saved: ${err instanceof Error ? err.message : err}`);
        }
        const [row] = await ownerDb
          .insert(influxInstances)
          .values({ organization_id: s.orgId, name: body.name.trim(), url, token: body.token ? encryptSecret(body.token) : null, manage: body.manage ?? true, created_by: s.userId })
          .returning();
        await check(row!);
        return { id: row!.id };
      },
      { body: t.Object({ name: t.String({ minLength: 1, maxLength: 80 }), url: t.String({ maxLength: 300 }), token: t.Optional(t.String({ maxLength: 500 })), manage: t.Optional(t.Boolean()) }) },
    )
    .patch(
      `${base}/:id`,
      async ({ request, set, params, body }) => {
        const s = await guard(request, set, params as Record<string, string>);
        if ("error" in s) return s;
        const v = await one(s, set, params.id);
        if ("error" in v) return v;
        const patch: Partial<typeof influxInstances.$inferInsert> = { updated_at: new Date() };
        if (body.name) patch.name = body.name.trim();
        if (body.manage !== undefined) patch.manage = body.manage;
        if (body.url !== undefined) {
          const url = normalizeUrl(body.url);
          if (!url) return fail(set, 400, "the address must be http(s)://host:port, with no path");
          patch.url = url;
        }
        if (body.token) patch.token = encryptSecret(body.token);
        if (patch.url || patch.token) {
          try {
            await ping({ url: patch.url ?? v.i.url, token: body.token || (v.i.token ? decryptSecret(v.i.token) : null) });
          } catch (err) {
            return fail(set, 400, `not saved: ${err instanceof Error ? err.message : err}`);
          }
        }
        const [row] = await ownerDb.update(influxInstances).set(patch).where(eq(influxInstances.id, v.i.id)).returning();
        // linked services (Integrations > Services) follow the server's new address/token; their adapters restart
        if (patch.url || patch.token) await syncLinkedServices(v.i.id);
        await check(row!);
        return { ok: true };
      },
      { body: t.Object({ name: t.Optional(t.String({ minLength: 1, maxLength: 80 })), url: t.Optional(t.String({ maxLength: 300 })), token: t.Optional(t.String({ maxLength: 500 })), manage: t.Optional(t.Boolean()) }) },
    )
    .delete(`${base}/:id`, async ({ request, set, params }) => {
      const s = await guard(request, set, params as Record<string, string>);
      if ("error" in s) return s;
      const v = await one(s, set, params.id);
      if ("error" in v) return v;
      const linked = await linkedNames(v.i.id);
      if (linked.length) return fail(set, 409, `services still use this server: ${linked.join(", ")} (Integrations > Services): point them elsewhere first`);
      await ownerDb.delete(influxInstances).where(eq(influxInstances.id, v.i.id));
      return { ok: true };
    })
    .post(`${base}/:id/test`, async ({ request, set, params }) => {
      const s = await guard(request, set, params as Record<string, string>);
      if ("error" in s) return s;
      const v = await one(s, set, params.id, false);
      if ("error" in v) return v;
      return check(v.i);
    })
    .post(
      `${base}/:id/databases`,
      async ({ request, set, params, body }) => {
        const s = await guard(request, set, params as Record<string, string>);
        if ("error" in s) return s;
        const v = await one(s, set, params.id);
        if ("error" in v) return v;
        if (!v.i.manage) return fail(set, 409, "zc8 only reads this instance (management is off)");
        if (!INFLUX_DB_NAME.test(body.name) || body.name.startsWith("_")) return fail(set, 400, "database names: letters, digits, _ and -, up to 64, not starting with _");
        if (!retentionOk(body.retention)) return fail(set, 400, 'retention like "90d", "12h" or "2w", or empty to keep forever');
        const assigned = s.platform ? await orgIdOf(body.org) : s.orgId;
        if (assigned === undefined) return fail(set, 400, "unknown organization");
        try {
          await createDatabase(target(v.i), body.name, body.retention || null);
        } catch (err) {
          return fail(set, err instanceof InfluxError && err.status === 409 ? 409 : 400, err instanceof Error ? err.message : String(err));
        }
        await label(v.i.id, body.name, { data_class: body.dataClass ?? null, role: body.role ?? null, organization_id: assigned, created_by_zc8: true, created_by: s.userId });
        return { ok: true };
      },
      {
        body: t.Object({
          name: t.String({ maxLength: 64 }),
          retention: t.Optional(t.Nullable(t.String({ maxLength: 10 }))),
          dataClass: t.Optional(t.Nullable(oneOf(DATA_CLASS_CODES))),
          role: t.Optional(t.Nullable(oneOf(INFLUX_DB_ROLES))),
          org: t.Optional(t.Nullable(t.String({ maxLength: 80 }))),
        }),
      },
    )
    .post(
      `${base}/:id/layout`,
      async ({ request, set, params, body }) => {
        const s = await guard(request, set, params as Record<string, string>);
        if ("error" in s) return s;
        const v = await one(s, set, params.id);
        if ("error" in v) return v;
        if (!v.i.manage) return fail(set, 409, "zc8 only reads this instance (management is off)");
        const cls = body.dataClass as DataClass;
        // the class's retention is the default; each server may choose its own when the databases are created
        const retention = { main: body.mainRetention ?? DATA_CLASSES[cls].main, audit: body.auditRetention ?? DATA_CLASSES[cls].audit };
        if (!retentionOk(retention.main) || !retentionOk(retention.audit)) return fail(set, 400, 'retention like "90d", "12h" or "2w", or empty to keep forever');
        const assigned = s.platform ? await orgIdOf(body.org) : s.orgId;
        if (assigned === undefined) return fail(set, 400, "unknown organization");
        const existing = new Set((await listDatabases(target(v.i)).catch(() => [])).filter((d) => !d.deleted).map((d) => d.name));
        const made: string[] = [];
        for (const role of ["main", "audit"] as const) {
          const name = influxDbName(cls, role);
          if (existing.has(name)) continue; // already there: keep it (its retention can't change on Core)
          try {
            await createDatabase(target(v.i), name, retention[role] || null);
          } catch (err) {
            return fail(set, 400, `${made.length ? `created ${made.join(", ")}; ` : ""}${name}: ${err instanceof Error ? err.message : err}`);
          }
          made.push(name);
          await label(v.i.id, name, { data_class: cls, role, organization_id: assigned, created_by_zc8: true, created_by: s.userId });
        }
        return { created: made };
      },
      {
        body: t.Object({
          dataClass: oneOf(DATA_CLASS_CODES),
          mainRetention: t.Optional(t.String({ maxLength: 10 })),
          auditRetention: t.Optional(t.String({ maxLength: 10 })),
          org: t.Optional(t.Nullable(t.String({ maxLength: 80 }))),
        }),
      },
    )
    .patch(
      `${base}/:id/databases/:name`,
      async ({ request, set, params, body }) => {
        const s = await guard(request, set, params as Record<string, string>);
        if ("error" in s) return s;
        const v = await one(s, set, params.id);
        if ("error" in v) return v;
        const patch: { data_class?: string | null; role?: string | null; organization_id?: string | null } = {};
        if (body.dataClass !== undefined) patch.data_class = body.dataClass;
        if (body.role !== undefined) patch.role = body.role;
        if (s.platform && body.org !== undefined) {
          const id = await orgIdOf(body.org);
          if (id === undefined) return fail(set, 400, "unknown organization");
          patch.organization_id = id;
        }
        await label(v.i.id, params.name, patch);
        return { ok: true };
      },
      {
        body: t.Object({
          dataClass: t.Optional(t.Nullable(oneOf(DATA_CLASS_CODES))),
          role: t.Optional(t.Nullable(oneOf(INFLUX_DB_ROLES))),
          org: t.Optional(t.Nullable(t.String({ maxLength: 80 }))),
        }),
      },
    )
    .delete(
      `${base}/:id/databases/:name`,
      async ({ request, set, params, body }) => {
        const s = await guard(request, set, params as Record<string, string>);
        if ("error" in s) return s;
        const v = await one(s, set, params.id);
        if ("error" in v) return v;
        if (!v.i.manage) return fail(set, 409, "zc8 only reads this instance (management is off)");
        if (body.confirm !== params.name) return fail(set, 400, "type the database name to confirm");
        const users = await servicesUsing(v.i, params.name);
        if (users.length) return fail(set, 409, `still used by ${users.join(", ")} (Integrations > Services): switch it off or point it elsewhere first`);
        try {
          await deleteDatabase(target(v.i), params.name);
        } catch (err) {
          return fail(set, 400, err instanceof Error ? err.message : String(err));
        }
        await ownerDb.delete(influxDatabases).where(and(eq(influxDatabases.instance_id, v.i.id), eq(influxDatabases.name, params.name)));
        return { ok: true };
      },
      { body: t.Object({ confirm: t.String({ maxLength: 64 }) }) },
    );
}

// Upsert zc8's labels for one database.
async function label(instanceId: string, name: string, v: { data_class?: string | null; role?: string | null; organization_id?: string | null; created_by_zc8?: boolean; created_by?: string | null }) {
  await ownerDb
    .insert(influxDatabases)
    .values({ instance_id: instanceId, name, ...v })
    .onConflictDoUpdate({ target: [influxDatabases.instance_id, influxDatabases.name], set: { ...v, updated_at: new Date() } });
}

export const influxRoutes = new Elysia()
  .use(
    influxRoutesFor("/api/orgs/:org/influx/instances", async (request, set, params) => {
      const ctx = await requireOrgAdmin(request, set, params.org!);
      if ("error" in ctx) return { error: ctx.error as string };
      return { orgId: ctx.org.id, userId: ctx.userId, platform: false };
    }),
  )
  .use(
    influxRoutesFor("/api/platform/influx/instances", async (request, set) => {
      const ctx = await requirePlatformAdmin(request, set);
      if ("error" in ctx) return { error: ctx.error as string };
      return { orgId: null, userId: ctx.session.user.id, platform: true };
    }),
  );
