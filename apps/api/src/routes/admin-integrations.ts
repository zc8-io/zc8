// Admin console, integrations (apps/docs/src/content/docs/engineering/decisions.md D1-D4): services (typed config per
// service type, secrets encrypted and write-only), integration profiles, the services a profile
// routes through, and the sources that feed it.
//
//   GET    /api/orgs/:org/admin/integrations
//   POST   /api/orgs/:org/services                  { name, service_type, team_id?, provider_id?, description?, config }
//   PATCH  /api/orgs/:org/services/:id              { name?, description?, is_active?, team_id?, provider_id?, config? }
//   DELETE /api/orgs/:org/services/:id
//   POST   /api/orgs/:org/profiles/:id/sources      { kind, source_org?, team_id?, device_group_id?, device_id?, sensor_types? }
//   DELETE /api/orgs/:org/profiles/:id/sources/:sourceId
//
// D83: profiles are internal -- each service has exactly one (created with it, deleted with it); its sources
// are the service's "what to send". The list returns each service's profile_id and sources.
//
// Secrets: a config secret field set to a non-empty string is encrypted (src/lib/secrets.ts);
// null clears it; omitted keeps it. Responses only ever say whether it is set.
import { Elysia, t } from "elysia";
import { and, asc, eq, inArray, ne, or, sql } from "drizzle-orm";
import { db, ownerDb } from "../db/client";
import { requireOrgAdmin } from "../access/org-admin";
import { encryptSecret } from "../lib/secrets";
import { organization } from "../db/auth/schema";
import { projects } from "../db/projects/schema";
import {
  deviceGroupDevices,
  deviceGroupSensorTypes,
  deviceGroups,
  deviceModelSensors,
  deviceModels,
  devices,
  sensorTypes,
} from "../db/schema";
import {
  integrationProfileServices,
  integrationProfileSourceSensorTypes,
  integrationProfileSources,
  integrationProfiles,
  SERVICE_TYPES,
  serviceProviders,
  services,
  SOURCE_KINDS,
  type ServiceType,
} from "../db/transport/schema";
import { configFields, pickConfig, SECRET_COLUMNS, SERVICE_TYPE_SPECS } from "../transport/types";
import { INFLUX_SERVICE_TYPES, resolveLink } from "../influx/link";
import { issueServiceCredential } from "../transport/credentials";
import { oneOf } from "../lib/one-of";

function pgCode(err: unknown): string | undefined {
  return (err as { cause?: { errno?: string } } | null)?.cause?.errno;
}

// Encrypt secret fields in a picked config (by TS property name == column name here).
function sealSecrets(config: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(config)) {
    if (SECRET_COLUMNS.has(k)) {
      if (v === null || v === "") out[k] = null;
      else if (typeof v === "string") out[k] = encryptSecret(v);
    } else out[k] = v;
  }
  return out;
}

// Config as returned to the browser: secrets replaced by { set: boolean }.
function maskSecrets(row: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!row) return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    if (k === "service_id" || k === "created_at" || k === "updated_at") continue;
    out[k] = SECRET_COLUMNS.has(k) ? { set: v !== null && v !== "" } : v;
  }
  return out;
}

// Sensor types a device / device group can emit per the catalog (null = unrestricted kinds).
// `via`: ownerDb when the device/group belongs to another org (a public cross-org source) -- RLS
// would hide it from the request's own `db`.
async function emittedTypes(kind: string, id: string | null | undefined, via: typeof db = db): Promise<Set<string> | null> {
  if (!id || (kind !== "device" && kind !== "device_group")) return null;
  const base = via
    .selectDistinct({ st: deviceModelSensors.sensor_type })
    .from(devices)
    .innerJoin(deviceModels, eq(deviceModels.code, devices.device_model))
    .innerJoin(deviceModelSensors, eq(deviceModelSensors.device_model_id, deviceModels.id));
  const rows =
    kind === "device"
      ? await base.where(eq(devices.id, id))
      : await base.innerJoin(deviceGroupDevices, eq(deviceGroupDevices.device_id, devices.id)).where(eq(deviceGroupDevices.device_group_id, id));
  return new Set(rows.map((r) => r.st));
}

const orgParam = t.Object({ org: t.String() });
const idParams = t.Object({ org: t.String(), id: t.String() });

export const adminIntegrationRoutes = new Elysia()
  .get(
    "/api/orgs/:org/admin/integrations",
    async ({ request, set, params }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      const orgId = ctx.org.id;
      const [providers, serviceRows, profileRows, links, sources, sourceTypes, teams, groups, orgDevices, publicDevices, publicGroups, vocabulary] =
        await Promise.all([
          db.select().from(serviceProviders).orderBy(asc(serviceProviders.code)),
          db.select().from(services).where(eq(services.organization_id, orgId)).orderBy(asc(services.name)),
          db.select().from(integrationProfiles).where(eq(integrationProfiles.organization_id, orgId)).orderBy(asc(integrationProfiles.name)),
          db.select().from(integrationProfileServices).where(eq(integrationProfileServices.organization_id, orgId)),
          db.select().from(integrationProfileSources).where(eq(integrationProfileSources.organization_id, orgId)),
          db
            .select({ source_id: integrationProfileSourceSensorTypes.source_id, sensor_type: integrationProfileSourceSensorTypes.sensor_type })
            .from(integrationProfileSourceSensorTypes)
            .innerJoin(integrationProfileSources, eq(integrationProfileSources.id, integrationProfileSourceSensorTypes.source_id))
            .where(eq(integrationProfileSources.organization_id, orgId)),
          db.select({ id: projects.id, slug: projects.slug, displayName: projects.displayName }).from(projects).where(eq(projects.organizationId, orgId)),
          db.select({ id: deviceGroups.id, name: deviceGroups.name, team_id: deviceGroups.team_id }).from(deviceGroups).where(eq(deviceGroups.organization_id, orgId)),
          db
            .select({ id: devices.id, model: devices.device_model, serial: devices.serial_number, dev_eui: devices.dev_eui })
            .from(devices)
            .where(eq(devices.organization_id, orgId))
            .orderBy(asc(devices.device_model)),
          // Other orgs' public data a profile here may subscribe to (D1 cross-org sharing).
          // Deliberately cross-org: the owner pool, since RLS confines `db` to this org (D7) --
          // and every row is filtered to visibility public right here.
          ownerDb
            .select({ id: devices.id, model: devices.device_model, serial: devices.serial_number, org: organization.slug, org_id: organization.id })
            .from(devices)
            .innerJoin(organization, eq(organization.id, devices.organization_id))
            .where(and(ne(devices.organization_id, orgId), eq(devices.visibility, "public")))
            .limit(500),
          ownerDb
            .selectDistinct({ id: deviceGroups.id, name: deviceGroups.name, org: organization.slug, org_id: organization.id })
            .from(deviceGroups)
            .innerJoin(organization, eq(organization.id, deviceGroups.organization_id))
            .leftJoin(deviceGroupSensorTypes, eq(deviceGroupSensorTypes.device_group_id, deviceGroups.id))
            .where(and(ne(deviceGroups.organization_id, orgId), or(eq(deviceGroups.visibility, "public"), eq(deviceGroupSensorTypes.visibility, "public"))))
            .limit(500),
          db.select({ code: sensorTypes.code, unit: sensorTypes.unit }).from(sensorTypes).where(eq(sensorTypes.in_decoders, true)).orderBy(asc(sensorTypes.code)),
        ]);

      const configs = new Map<string, Record<string, unknown>>();
      for (const type of SERVICE_TYPES) {
        const ids = serviceRows.filter((s) => s.service_type === type).map((s) => s.id);
        if (!ids.length) continue;
        const table = SERVICE_TYPE_SPECS[type].table as typeof services; // any table with service_id
        const rows = (await db.select().from(table).where(inArray(sql`service_id`, ids))) as unknown as Record<string, unknown>[];
        for (const r of rows) configs.set(r.service_id as string, r);
      }

      return {
        types: SERVICE_TYPES.map((type) => ({ type, ...SERVICE_TYPE_SPECS[type], table: undefined, fields: configFields(type) })),
        providers,
        services: serviceRows.map((s) => ({
          ...s,
          direction: SERVICE_TYPE_SPECS[s.service_type].direction,
          config: maskSecrets(configs.get(s.id)),
          profiles: links.filter((l) => l.service_id === s.id).map((l) => l.profile_id),
          // D83: its own profile = its "what to send"
          profile_id: profileRows.find((p) => p.service_id === s.id)?.id ?? null,
          sources: sources
            .filter((x) => x.profile_id === profileRows.find((p) => p.service_id === s.id)?.id)
            .map((x) => ({ ...x, sensor_types: sourceTypes.filter((st) => st.source_id === x.id).map((st) => st.sensor_type) })),
        })),
        profiles: profileRows.map((p) => ({
          ...p,
          services: links.filter((l) => l.profile_id === p.id).map(({ service_id, role, priority, is_active, topic_template }) => ({ service_id, role, priority, is_active, topic_template })),
          sources: sources
            .filter((s) => s.profile_id === p.id)
            .map((s) => ({ ...s, sensor_types: sourceTypes.filter((st) => st.source_id === s.id).map((st) => st.sensor_type) })),
        })),
        options: {
          teams: teams.map((t) => ({ id: t.id, slug: t.slug, name: t.displayName?.pt ?? t.displayName?.en ?? t.slug })),
          groups,
          devices: orgDevices,
          publicDevices,
          publicGroups,
          sensorTypes: vocabulary,
        },
      };
    },
    { params: orgParam, detail: { summary: "Org integrations (admin)", tags: ["admin"] } },
  )

  // ── services ────────────────────────────────────────────────────────────────────────────
  .post(
    "/api/orgs/:org/services",
    async ({ request, set, params, body }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      const type = body.service_type as ServiceType;
      const spec = SERVICE_TYPE_SPECS[type];
      // D79 step 3: an InfluxDB service on a registered server takes its address and token from it.
      let config = sealSecrets(pickConfig(type, body.config ?? {}));
      const raw = (body.config ?? {}) as Record<string, unknown>;
      if (INFLUX_SERVICE_TYPES.has(type) && raw.instance_id) {
        const link = await resolveLink(ctx.org.id, String(raw.instance_id), raw.database);
        if ("error" in link) {
          set.status = 400;
          return { error: link.error as string };
        }
        config = { ...config, ...link };
      }
      try {
        const id = await db.transaction(async (tx) => {
          const [svc] = await tx
            .insert(services)
            .values({
              organization_id: ctx.org.id,
              team_id: body.team_id || null,
              name: body.name,
              description: body.description ?? null,
              service_type: type,
              provider_id: body.provider_id || null,
              is_lorawan: body.is_lorawan ?? false,
              created_by: ctx.userId,
              updated_by: ctx.userId,
            })
            .returning({ id: services.id });
          await tx.insert(spec.table).values({ service_id: svc.id, ...config } as never);
          await issueServiceCredential(tx, svc.id);
          // D83: the service's own "what to send" -- one profile per service, never shown as such
          const [prof] = await tx
            .insert(integrationProfiles)
            .values({ organization_id: ctx.org.id, team_id: body.team_id || null, name: body.name, service_id: svc.id, created_by: ctx.userId })
            .returning({ id: integrationProfiles.id });
          await tx.insert(integrationProfileServices).values({ organization_id: ctx.org.id, profile_id: prof!.id, service_id: svc.id, role: spec.direction });
          return svc.id;
        });
        set.status = 201;
        return { id };
      } catch (err) {
        if (pgCode(err) === "23505") {
          set.status = 409;
          return { error: `a service named "${body.name}" already exists` };
        }
        if (pgCode(err) === "23502") {
          set.status = 400;
          return { error: "missing a required config field" };
        }
        if (pgCode(err) === "23503") {
          set.status = 400;
          return { error: "team or provider is not valid for this organization" };
        }
        if (err instanceof Error && err.message.startsWith("SECRETS_KEY")) {
          set.status = 503;
          return { error: err.message };
        }
        throw err;
      }
    },
    {
      params: orgParam,
      body: t.Object({
        name: t.String({ minLength: 1, maxLength: 120 }),
        service_type: oneOf(SERVICE_TYPES),
        description: t.Optional(t.String()),
        team_id: t.Optional(t.Nullable(t.String())),
        provider_id: t.Optional(t.Nullable(t.String())),
        is_lorawan: t.Optional(t.Boolean()),
        config: t.Optional(t.Record(t.String(), t.Unknown())),
      }),
      detail: { summary: "Create a service", tags: ["admin"] },
    },
  )
  .patch(
    "/api/orgs/:org/services/:id",
    async ({ request, set, params, body }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      const [svc] = await db.select().from(services).where(and(eq(services.id, params.id), eq(services.organization_id, ctx.org.id)));
      if (!svc) {
        set.status = 404;
        return { error: "service not found" };
      }
      const { config, ...fields } = body;
      const table = SERVICE_TYPE_SPECS[svc.service_type].table as typeof services;
      let patch = config ? sealSecrets(pickConfig(svc.service_type, config)) : null;
      // D79 step 3: linked to a registered InfluxDB server -> its address/token win over typed ones;
      // instance_id null unlinks (the copied values stay, editable again).
      if (patch && INFLUX_SERVICE_TYPES.has(svc.service_type)) {
        const [cur] = (await db.select().from(table).where(sql`service_id = ${svc.id}`)) as unknown as { instance_id: string | null; database: string }[];
        const c = config as Record<string, unknown>;
        const instanceId = "instance_id" in c ? (c.instance_id as string | null) : (cur?.instance_id ?? null);
        if (instanceId) {
          const link = await resolveLink(ctx.org.id, instanceId, (config as Record<string, unknown>).database ?? cur?.database);
          if ("error" in link) {
            set.status = 400;
            return { error: link.error as string };
          }
          patch = { ...patch, ...link };
        }
      }
      try {
        await db.transaction(async (tx) => {
          // updated_at always moves: the Go WorkerManager restarts the adapter on change (D2).
          await tx.update(services).set({ ...fields, updated_by: ctx.userId, updated_at: new Date() }).where(eq(services.id, svc.id));
          if (fields.name) await tx.update(integrationProfiles).set({ name: fields.name, updated_at: new Date() }).where(eq(integrationProfiles.service_id, svc.id));
          if (patch) await tx.update(table).set({ ...patch, updated_at: new Date() } as never).where(sql`service_id = ${svc.id}`);
        });
        return { ok: true };
      } catch (err) {
        if (pgCode(err) === "23505") {
          set.status = 409;
          return { error: "a service with that name already exists" };
        }
        if (err instanceof Error && err.message.startsWith("SECRETS_KEY")) {
          set.status = 503;
          return { error: err.message };
        }
        throw err;
      }
    },
    {
      params: idParams,
      body: t.Object({
        name: t.Optional(t.String({ minLength: 1, maxLength: 120 })),
        description: t.Optional(t.Nullable(t.String())),
        is_active: t.Optional(t.Boolean()),
        team_id: t.Optional(t.Nullable(t.String())),
        provider_id: t.Optional(t.Nullable(t.String())),
        config: t.Optional(t.Record(t.String(), t.Unknown())),
      }),
      detail: { summary: "Update a service / its config", tags: ["admin"] },
    },
  )
  .delete(
    "/api/orgs/:org/services/:id",
    async ({ request, set, params }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      const [row] = await db
        .delete(services)
        .where(and(eq(services.id, params.id), eq(services.organization_id, ctx.org.id)))
        .returning({ id: services.id });
      if (!row) {
        set.status = 404;
        return { error: "service not found" };
      }
      return { ok: true };
    },
    { params: idParams, detail: { summary: "Delete a service", tags: ["admin"] } },
  )

  .post(
    "/api/orgs/:org/services/:id/credential",
    async ({ request, set, params }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      const [svc] = await db.select({ id: services.id }).from(services).where(and(eq(services.id, params.id), eq(services.organization_id, ctx.org.id)));
      if (!svc) {
        set.status = 404;
        return { error: "service not found" };
      }
      await db.transaction(async (tx) => {
        await issueServiceCredential(tx, svc.id);
        // Moving updated_at makes the worker restart the adapter with the new identity.
        await tx.update(services).set({ updated_at: new Date(), updated_by: ctx.userId }).where(eq(services.id, svc.id));
      });
      return { ok: true };
    },
    { params: idParams, detail: { summary: "Rotate a service's NATS identity", tags: ["admin"] } },
  )

  // ── profiles ────────────────────────────────────────────────────────────────────────────
  .post(
    "/api/orgs/:org/profiles/:id/sources",
    async ({ request, set, params, body }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      const [profile] = await db
        .select({ id: integrationProfiles.id })
        .from(integrationProfiles)
        .where(and(eq(integrationProfiles.id, params.id), eq(integrationProfiles.organization_id, ctx.org.id)));
      if (!profile) {
        set.status = 404;
        return { error: "profile not found" };
      }

      let sourceOrgId = ctx.org.id;
      if (body.source_org && body.source_org !== ctx.org.slug) {
        const [other] = await db.select({ id: organization.id }).from(organization).where(eq(organization.slug, body.source_org));
        if (!other) {
          set.status = 400;
          return { error: "unknown source organization" };
        }
        sourceOrgId = other.id;
      }
      const crossOrg = sourceOrgId !== ctx.org.id;
      const target = body.kind === "team" ? body.team_id : body.kind === "device_group" ? body.device_group_id : body.kind === "device" ? body.device_id : null;
      if (body.kind !== "organization" && !target) {
        set.status = 400;
        return { error: `${body.kind}_id is required for a ${body.kind} source` };
      }

      // D1: another org's data only when it is public. Reading another org's rows is deliberate
      // here, so these checks go through ownerDb (RLS confines `db` to this org, D7).
      if (crossOrg) {
        if (body.kind === "device") {
          const [d] = await ownerDb.select({ v: devices.visibility }).from(devices).where(and(eq(devices.id, target!), eq(devices.organization_id, sourceOrgId)));
          if (d?.v !== "public") {
            set.status = 403;
            return { error: "another organization's device can only be a source when it is public" };
          }
        } else if (body.kind === "device_group") {
          const [g] = await ownerDb
            .select({ v: deviceGroups.visibility })
            .from(deviceGroups)
            .where(and(eq(deviceGroups.id, target!), eq(deviceGroups.organization_id, sourceOrgId)));
          const publicTypes = await ownerDb
            .select({ st: deviceGroupSensorTypes.sensor_type })
            .from(deviceGroupSensorTypes)
            .where(and(eq(deviceGroupSensorTypes.device_group_id, target!), eq(deviceGroupSensorTypes.visibility, "public")));
          if (!g || (g.v !== "public" && publicTypes.length === 0)) {
            set.status = 403;
            return { error: "another organization's device group can only be a source when it (or some of its sensor types) is public" };
          }
        }
        // organization/team cross-org sources: only their public data ever flows (NATS `p` grant).
      }

      // Sensor-type filter: vocabulary only (FK), and for device/group sources only types those
      // devices' models emit, per the catalog.
      const wanted = [...new Set(body.sensor_types ?? [])];
      if (wanted.length) {
        const emitted = await emittedTypes(body.kind, target, crossOrg ? ownerDb : db);
        const bad = wanted.filter((st) => emitted && !emitted.has(st));
        if (bad.length) {
          set.status = 400;
          return { error: `not emitted by this ${body.kind} (per the device catalog): ${bad.join(", ")}` };
        }
      }

      try {
        const sourceId = await db.transaction(async (tx) => {
          const [src] = await tx
            .insert(integrationProfileSources)
            .values({
              organization_id: ctx.org.id,
              profile_id: profile.id,
              kind: body.kind,
              source_organization_id: sourceOrgId,
              team_id: body.kind === "team" ? target : null,
              device_group_id: body.kind === "device_group" ? target : null,
              device_id: body.kind === "device" ? target : null,
              created_by: ctx.userId,
            })
            .returning({ id: integrationProfileSources.id });
          if (wanted.length) {
            await tx.insert(integrationProfileSourceSensorTypes).values(wanted.map((sensor_type) => ({ source_id: src.id, sensor_type })));
          }
          return src.id;
        });
        set.status = 201;
        return { id: sourceId };
      } catch (err) {
        if (pgCode(err) === "23503") {
          set.status = 400;
          return { error: "the source does not belong to the given organization, or a sensor type is not in the decoder vocabulary" };
        }
        throw err;
      }
    },
    {
      params: idParams,
      body: t.Object({
        kind: oneOf(SOURCE_KINDS),
        source_org: t.Optional(t.String()),
        team_id: t.Optional(t.String()),
        device_group_id: t.Optional(t.String()),
        device_id: t.Optional(t.String()),
        sensor_types: t.Optional(t.Array(t.String())),
      }),
      detail: { summary: "Add a source to a profile", tags: ["admin"] },
    },
  )
  .delete(
    "/api/orgs/:org/profiles/:id/sources/:sourceId",
    async ({ request, set, params }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      await db
        .delete(integrationProfileSources)
        .where(
          and(
            eq(integrationProfileSources.organization_id, ctx.org.id),
            eq(integrationProfileSources.profile_id, params.id),
            eq(integrationProfileSources.id, params.sourceId),
          ),
        );
      return { ok: true };
    },
    { params: t.Object({ org: t.String(), id: t.String(), sourceId: t.String() }), detail: { summary: "Remove a profile source", tags: ["admin"] } },
  );
