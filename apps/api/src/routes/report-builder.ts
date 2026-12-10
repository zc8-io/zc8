// Reports app API (DECISIONS.md D22): PDF reports rendered server-side from a template over a
// selection of assets/devices/sensors. Everything is per org and needs the `reports` app.
//   GET    /api/orgs/:org/reports/options            picker data: assets, devices, sensors, templates
//   POST   /api/orgs/:org/reports/render             { template, selection, period, ..., format? } -> PDF/CSV/XLSX
//   POST   /api/orgs/:org/reports/send               same + { recipients } -> emails the PDF
//   GET    /api/orgs/:org/reports/saved              saved reports (+ their schedule)
//   POST   /api/orgs/:org/reports/saved              create
//   PATCH  /api/orgs/:org/reports/saved/:id          update
//   DELETE /api/orgs/:org/reports/saved/:id
//   POST   /api/orgs/:org/reports/saved/:id/render   { format? } -> PDF/CSV/XLSX
//   POST   /api/orgs/:org/reports/saved/:id/send     emails it to its recipients now
//   GET    /api/orgs/:org/reports/deliveries         recent email deliveries
// Scheduled deliveries: src/reports/scheduler.ts.
import { Elysia, t } from "elysia";
import { appView, isDeniedView, type DeviceScope } from "../access/app-view";
import { and, desc, eq } from "drizzle-orm";
import { db, ownerDb } from "../db/client";
import { organization } from "../db/auth/schema";
import { REPORT_PERIODS, REPORT_SCHEDULES, REPORT_TEMPLATES, reportDeliveries, savedReports, type ReportParams, type ReportSelection } from "../db/reports/schema";
import { isDenied, resolveAccess } from "../access/guard";
import { listOrgSensors } from "../data/registry";
import { expandGroups, visibleGroups } from "../data/groups";
import { resolvePeriod } from "../reports/period";
import { asLocale } from "../reports/i18n";
import { deliverReport } from "../reports/deliver";
import { REPORT_FORMATS, renderReport, type ReportFormat } from "../reports/render";

type Set = { status?: number | string };

async function access(request: Request, set: Set, orgSlug: string) {
  const a = await resolveAccess(request, ["reports"], { orgParam: "org" }, { org: orgSlug });
  if (isDenied(a)) {
    set.status = a.status;
    return { error: a.error } as const;
  }
  if (a.kind !== "user") {
    set.status = 400;
    return { error: "reports are per user/org" } as const;
  }
  // Org display name for the PDF header (auth.organization isn't tenant data).
  const [org] = await ownerDb.select({ name: organization.name }).from(organization).where(eq(organization.id, a.orgId));
  const view = await appView(a, "reports");
  if (isDeniedView(view)) {
    set.status = view.status;
    return { error: view.error } as const;
  }
  return { orgId: a.orgId, orgSlug: a.orgSlug, orgName: org?.name ?? a.orgSlug, userId: a.userId, role: a.role, scope: view as DeviceScope };
}

const selectionSchema = t.Object({
  assets: t.Optional(t.Array(t.String({ format: "uuid" }), { maxItems: 500 })),
  devices: t.Optional(t.Array(t.String({ format: "uuid" }), { maxItems: 500 })),
  sensors: t.Optional(t.Array(t.String({ format: "uuid" }), { maxItems: 1000 })),
  groups: t.Optional(t.Array(t.String({ format: "uuid" }), { maxItems: 50 })),
});
const paramsSchema = t.Object({
  title: t.Optional(t.String({ maxLength: 120 })),
  tariff: t.Optional(t.Number({ minimum: 0 })),
  currency: t.Optional(t.String({ minLength: 3, maxLength: 3 })),
  litersPerPulse: t.Optional(t.Number({ exclusiveMinimum: 0 })),
  sensorTypes: t.Optional(t.Array(t.String(), { maxItems: 50 })),
  includeReadings: t.Optional(t.Boolean()),
});
const DATE = t.String({ minLength: 10, maxLength: 40 }); // YYYY-MM-DD or ISO date-time (src/reports/period.ts)
const specFields = {
  template: t.Union(REPORT_TEMPLATES.map((x) => t.Literal(x))),
  selection: selectionSchema,
  params: t.Optional(paramsSchema),
  period: t.Union(REPORT_PERIODS.map((x) => t.Literal(x))),
  periodStart: t.Optional(t.Union([DATE, t.Null()])),
  periodEnd: t.Optional(t.Union([DATE, t.Null()])),
  locale: t.Optional(t.String()),
};
const formatField = t.Optional(t.Union(REPORT_FORMATS.map((x) => t.Literal(x))));
const specSchema = t.Object({ ...specFields, format: formatField });
const recipientsSchema = t.Array(t.String({ format: "email" }), { minItems: 1, maxItems: 20 });
const savedSchema = t.Object({
  ...specFields,
  name: t.String({ minLength: 1, maxLength: 120 }),
  schedule: t.Optional(t.Union(REPORT_SCHEDULES.map((x) => t.Literal(x)))),
  recipients: t.Optional(t.Array(t.String({ format: "email" }), { maxItems: 20 })),
  enabled: t.Optional(t.Boolean()),
});

type Spec = {
  template: string;
  selection: ReportSelection;
  params?: ReportParams;
  period: (typeof REPORT_PERIODS)[number];
  periodStart?: string | null;
  periodEnd?: string | null;
  locale?: string;
};

function fileResponse(out: { bytes: Uint8Array; filename: string; contentType: string }) {
  return new Response(Buffer.from(out.bytes), {
    headers: { "Content-Type": out.contentType, "Content-Disposition": `attachment; filename="${out.filename}"`, "Cache-Control": "no-store" },
  });
}

// The EV statement (D60) names members and what they paid: xEV Charging managers only.
async function mayUseTemplate(ctx: { orgId: string; orgSlug: string; userId: string; role: string | null }, template: string) {
  if (template !== "ev") return true;
  const v = await appView({ kind: "user", orgId: ctx.orgId, orgSlug: ctx.orgSlug, userId: ctx.userId, role: ctx.role ?? "member" }, "ev");
  return !isDeniedView(v) && v.can("manage");
}

// Groups in a selection must be ones this user may pick (D58).
async function badGroups(ctx: { orgId: string; userId: string; role: string | null }, sel?: { groups?: string[] }) {
  if (!sel?.groups?.length) return null;
  const ok = new Set((await visibleGroups(ctx.orgId, ctx)).map((g) => g.id));
  return sel.groups.every((g) => ok.has(g)) ? null : "unknown group in the selection";
}

async function render(ctx: { orgId: string; orgSlug: string; orgName: string; userId?: string; role?: string | null }, spec: Spec, set: Set, format: ReportFormat = "pdf") {
  if (ctx.userId) {
    if (!(await mayUseTemplate({ orgId: ctx.orgId, orgSlug: ctx.orgSlug, userId: ctx.userId, role: ctx.role ?? null }, spec.template))) {
      set.status = 403;
      return { error: "the EV statement is for xEV Charging managers" };
    }
    const bad = await badGroups({ orgId: ctx.orgId, userId: ctx.userId, role: ctx.role ?? null }, spec.selection);
    if (bad) {
      set.status = 400;
      return { error: bad };
    }
  }
  try {
    const period = resolvePeriod(spec.period, spec.periodStart, spec.periodEnd);
    return await renderReport(spec.template, { ...ctx, selection: spec.selection, params: spec.params ?? {}, period, locale: asLocale(spec.locale) }, format);
  } catch (err) {
    set.status = 400;
    return { error: (err as Error).message };
  }
}

const idParams = t.Object({ org: t.String(), id: t.String({ format: "uuid" }) });

export const reportBuilderRoutes = new Elysia()
  .get(
    "/api/orgs/:org/reports/options",
    async ({ request, set, params }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      const o = await listOrgSensors(ctx.orgId, ctx.scope);
      return {
        templates: (await mayUseTemplate(ctx, "ev")) ? REPORT_TEMPLATES : REPORT_TEMPLATES.filter((x) => x !== "ev"),
        assets: o.assets,
        devices: o.devices,
        sensors: o.sensors.map((s) => ({ id: s.sensorId, label: s.label, type: s.sensorType, deviceId: s.deviceId, assetId: s.assetId, search: s.search })),
        // With their current members, so the page can preview what a group covers.
        groups: await Promise.all((await visibleGroups(ctx.orgId, ctx)).map(async (g) => ({ id: g.id, name: g.name, kind: g.kind, ...(await expandGroups(ctx.orgId, { groups: [g.id] })) }))),
      };
    },
    { params: t.Object({ org: t.String() }), detail: { summary: "Report picker options", tags: ["reports"] } },
  )
  .post(
    "/api/orgs/:org/reports/render",
    async ({ request, set, params, body }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      const out = await render(ctx, body, set, body.format);
      return "error" in out ? out : fileResponse(out);
    },
    { params: t.Object({ org: t.String() }), body: specSchema, detail: { summary: "Render a report (PDF, CSV or XLSX)", tags: ["reports"] } },
  )
  .post(
    "/api/orgs/:org/reports/send",
    async ({ request, set, params, body }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      const result = await deliverReport(ctx, body, body.recipients, null);
      if (!result.ok) set.status = 400;
      return result;
    },
    {
      params: t.Object({ org: t.String() }),
      body: t.Object({ ...specFields, recipients: recipientsSchema }),
      detail: { summary: "Email a report", tags: ["reports"] },
    },
  )
  .get(
    "/api/orgs/:org/reports/saved",
    async ({ request, set, params }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      return db.select().from(savedReports).where(eq(savedReports.organizationId, ctx.orgId)).orderBy(desc(savedReports.createdAt));
    },
    { params: t.Object({ org: t.String() }), detail: { summary: "Saved reports", tags: ["reports"] } },
  )
  .post(
    "/api/orgs/:org/reports/saved",
    async ({ request, set, params, body }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      try {
        resolvePeriod(body.period, body.periodStart, body.periodEnd);
      } catch (err) {
        set.status = 400;
        return { error: (err as Error).message };
      }
      const bad = await badGroups(ctx, body.selection);
      if (bad) {
        set.status = 400;
        return { error: bad };
      }
      if (!(await mayUseTemplate(ctx, body.template))) {
        set.status = 403;
        return { error: "the EV statement is for xEV Charging managers" };
      }
      const [row] = await db
        .insert(savedReports)
        .values({
          organizationId: ctx.orgId,
          name: body.name,
          template: body.template,
          selection: body.selection,
          params: body.params ?? {},
          period: body.period,
          periodStart: body.periodStart ?? null,
          periodEnd: body.periodEnd ?? null,
          schedule: body.schedule ?? "none",
          recipients: body.recipients ?? [],
          locale: asLocale(body.locale),
          enabled: body.enabled ?? true,
          createdBy: ctx.userId,
        })
        .returning();
      set.status = 201;
      return row;
    },
    { params: t.Object({ org: t.String() }), body: savedSchema, detail: { summary: "Save a report", tags: ["reports"] } },
  )
  .patch(
    "/api/orgs/:org/reports/saved/:id",
    async ({ request, set, params, body }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      const bad = await badGroups(ctx, body.selection);
      if (bad) {
        set.status = 400;
        return { error: bad };
      }
      if (body.template && !(await mayUseTemplate(ctx, body.template))) {
        set.status = 403;
        return { error: "the EV statement is for xEV Charging managers" };
      }
      const [row] = await db
        .update(savedReports)
        .set({ ...body, ...(body.locale ? { locale: asLocale(body.locale) } : {}), updatedAt: new Date() })
        .where(and(eq(savedReports.id, params.id), eq(savedReports.organizationId, ctx.orgId)))
        .returning();
      if (!row) {
        set.status = 404;
        return { error: "report not found" };
      }
      return row;
    },
    { params: idParams, body: t.Partial(savedSchema), detail: { summary: "Update a saved report", tags: ["reports"] } },
  )
  .delete(
    "/api/orgs/:org/reports/saved/:id",
    async ({ request, set, params }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      const [row] = await db
        .delete(savedReports)
        .where(and(eq(savedReports.id, params.id), eq(savedReports.organizationId, ctx.orgId)))
        .returning({ id: savedReports.id });
      if (!row) {
        set.status = 404;
        return { error: "report not found" };
      }
      return { ok: true };
    },
    { params: idParams, detail: { summary: "Delete a saved report", tags: ["reports"] } },
  )
  .post(
    "/api/orgs/:org/reports/saved/:id/render",
    async ({ request, set, params, body }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      const [r] = await db.select().from(savedReports).where(and(eq(savedReports.id, params.id), eq(savedReports.organizationId, ctx.orgId)));
      if (!r) {
        set.status = 404;
        return { error: "report not found" };
      }
      const out = await render(ctx, r, set, body?.format);
      return "error" in out ? out : fileResponse(out);
    },
    { params: idParams, body: t.Optional(t.Object({ format: formatField })), detail: { summary: "Render a saved report (PDF, CSV or XLSX)", tags: ["reports"] } },
  )
  .post(
    "/api/orgs/:org/reports/saved/:id/send",
    async ({ request, set, params }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      const [r] = await db.select().from(savedReports).where(and(eq(savedReports.id, params.id), eq(savedReports.organizationId, ctx.orgId)));
      if (!r) {
        set.status = 404;
        return { error: "report not found" };
      }
      if (!r.recipients.length) {
        set.status = 400;
        return { error: "this report has no recipients" };
      }
      const result = await deliverReport(ctx, r, r.recipients, r.id);
      if (!result.ok) set.status = 400;
      return result;
    },
    { params: idParams, detail: { summary: "Email a saved report now", tags: ["reports"] } },
  )
  .get(
    "/api/orgs/:org/reports/deliveries",
    async ({ request, set, params }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      return db.select().from(reportDeliveries).where(eq(reportDeliveries.organizationId, ctx.orgId)).orderBy(desc(reportDeliveries.sentAt)).limit(50);
    },
    { params: t.Object({ org: t.String() }), detail: { summary: "Recent report deliveries", tags: ["reports"] } },
  );
