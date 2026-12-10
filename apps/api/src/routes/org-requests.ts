// Self-service organization requests (apps/docs/src/content/docs/engineering/decisions.md D16: request + approval).
//
// Requester (any signed-in user with a verified email):
//   GET    /api/org-requests/mine          own requests, newest first
//   GET    /api/org-requests/slug/:slug    { available, slug } -- normalized, live form check
//   POST   /api/org-requests               { name, slug?, segment, message? } -> pending
//   DELETE /api/org-requests/:id           cancel an own pending request
// Platform admin (user.role "admin"):
//   GET    /api/platform/org-requests?status=pending|approved|rejected|cancelled|all
//   POST   /api/platform/org-requests/:id/approve   { plan? } -> the org (requester = owner)
//   POST   /api/platform/org-requests/:id/reject    { note? }
//
// Only platform admins can create organizations in Better Auth (allowUserToCreateOrganization,
// src/lib/auth.ts), so this queue is the only self-service path to a tenant -- approval can't be
// skipped by calling Better Auth directly. Approval creates the org through Better Auth (hooks:
// free subscription + plan apps), makes the requester its owner, and removes the approving
// operator, whom Better Auth always adds as the creator.
import { Elysia, t } from "elysia";
import { and, desc, eq } from "drizzle-orm";
import { RESERVED_ORG_SLUGS } from "@zc8/types";
import { ownerDb as db } from "../db/client";
import { auth } from "../lib/auth";
import { member, organization, user } from "../db/auth/schema";
import { ORG_REQUEST_STATUSES, ORG_SEGMENTS, orgRequests } from "../db/projects/schema";
import { plans } from "../db/billing/schema";
import { slugify } from "../lib/slug";
import { sendMail } from "../lib/mail";
import { setOrgPlan } from "../billing/limits";
import { webUrl } from "../lib/public-url";

type Set = { status?: number | string };


async function sessionUser(request: Request, set: Set) {
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) {
    set.status = 401;
    return { error: "sign in required" } as const;
  }
  return { user: session.user as typeof session.user & { role?: string } } as const;
}

async function platformAdmin(request: Request, set: Set) {
  const s = await sessionUser(request, set);
  if ("error" in s) return s;
  if (s.user.role !== "admin") {
    set.status = 404;
    return { error: "not found" } as const;
  }
  return s;
}

// Why a slug can't be used, or null when it can.
async function slugProblem(slug: string): Promise<string | null> {
  if (slug.length < 2) return "too short";
  if (RESERVED_ORG_SLUGS.has(slug)) return "reserved";
  const [org] = await db.select({ id: organization.id }).from(organization).where(eq(organization.slug, slug));
  if (org) return "taken";
  const [pending] = await db
    .select({ id: orgRequests.id })
    .from(orgRequests)
    .where(and(eq(orgRequests.slug, slug), eq(orgRequests.status, "pending")));
  return pending ? "requested" : null;
}

const SLUG_ERRORS: Record<string, string> = {
  "too short": "o endereço precisa ter ao menos 2 caracteres",
  reserved: "esse endereço é reservado pela plataforma",
  taken: "esse endereço já está em uso",
  requested: "já existe uma solicitação para esse endereço",
};

async function notifyPlatformAdmins(subject: string, text: string) {
  const admins = await db.select({ email: user.email }).from(user).where(eq(user.role, "admin"));
  await Promise.all(admins.map((a) => sendMail(a.email, subject, text).catch((e) => console.error("[org-requests] mail:", e))));
}

const pgCode = (err: unknown): string | undefined => {
  const e = err as { code?: string; errno?: string; cause?: { code?: string; errno?: string } };
  return e.cause?.errno ?? e.errno ?? e.cause?.code ?? e.code;
};

export const orgRequestRoutes = new Elysia()
  .get(
    "/api/org-requests/mine",
    async ({ request, set }) => {
      const s = await sessionUser(request, set);
      if ("error" in s) return s;
      const rows = await db
        .select({
          id: orgRequests.id,
          name: orgRequests.name,
          slug: orgRequests.slug,
          segment: orgRequests.segment,
          message: orgRequests.message,
          status: orgRequests.status,
          decisionNote: orgRequests.decisionNote,
          decidedAt: orgRequests.decidedAt,
          createdAt: orgRequests.createdAt,
          orgSlug: organization.slug,
        })
        .from(orgRequests)
        .leftJoin(organization, eq(organization.id, orgRequests.createdOrgId))
        .where(eq(orgRequests.requestedBy, s.user.id))
        .orderBy(desc(orgRequests.createdAt));
      return { emailVerified: s.user.emailVerified, requests: rows };
    },
    { detail: { summary: "My organization requests", tags: ["org-requests"] } },
  )
  .get(
    "/api/org-requests/slug/:slug",
    async ({ request, set, params }) => {
      const s = await sessionUser(request, set);
      if ("error" in s) return s;
      const slug = slugify(params.slug);
      const problem = await slugProblem(slug);
      return { slug, available: !problem, reason: problem ? SLUG_ERRORS[problem] : null };
    },
    { params: t.Object({ slug: t.String({ maxLength: 80 }) }), detail: { summary: "Is an org address available?", tags: ["org-requests"] } },
  )
  .post(
    "/api/org-requests",
    async ({ request, set, body }) => {
      const s = await sessionUser(request, set);
      if ("error" in s) return s;
      if (!s.user.emailVerified) {
        set.status = 403;
        return { error: "confirme seu email antes de solicitar uma organização" };
      }
      const slug = slugify(body.slug || body.name);
      const problem = await slugProblem(slug);
      if (problem) {
        set.status = problem === "too short" || problem === "reserved" ? 400 : 409;
        return { error: SLUG_ERRORS[problem] };
      }
      try {
        const [row] = await db
          .insert(orgRequests)
          .values({ requestedBy: s.user.id, name: body.name.trim(), slug, segment: body.segment, message: body.message?.trim() || null })
          .returning({ id: orgRequests.id });
        await notifyPlatformAdmins(
          `zc8: nova solicitação de organização — ${body.name}`,
          `${s.user.name} <${s.user.email}> solicitou a organização "${body.name}" (${slug}, ${body.segment}).\n\n${body.message ?? ""}\n\nAnalise em ${webUrl()}/admin`,
        );
        set.status = 201;
        return { id: row!.id, slug };
      } catch (err) {
        if (pgCode(err) === "23505") {
          set.status = 409;
          return { error: "você já tem uma solicitação pendente (ou esse endereço acabou de ser solicitado)" };
        }
        throw err;
      }
    },
    {
      body: t.Object({
        name: t.String({ minLength: 2, maxLength: 120 }),
        slug: t.Optional(t.String({ maxLength: 60 })),
        segment: t.Union(ORG_SEGMENTS.map((x) => t.Literal(x))),
        message: t.Optional(t.String({ maxLength: 2000 })),
      }),
      detail: { summary: "Request a new organization", tags: ["org-requests"] },
    },
  )
  .delete(
    "/api/org-requests/:id",
    async ({ request, set, params }) => {
      const s = await sessionUser(request, set);
      if ("error" in s) return s;
      const [row] = await db
        .update(orgRequests)
        .set({ status: "cancelled", decidedAt: new Date() })
        .where(and(eq(orgRequests.id, params.id), eq(orgRequests.requestedBy, s.user.id), eq(orgRequests.status, "pending")))
        .returning({ id: orgRequests.id });
      if (!row) {
        set.status = 404;
        return { error: "no pending request with that id" };
      }
      return { ok: true };
    },
    { params: t.Object({ id: t.String({ format: "uuid" }) }), detail: { summary: "Cancel my pending request", tags: ["org-requests"] } },
  )
  .get(
    "/api/platform/org-requests",
    async ({ request, set, query }) => {
      const s = await platformAdmin(request, set);
      if ("error" in s) return s;
      const status = (query.status ?? "pending") as (typeof ORG_REQUEST_STATUSES)[number] | "all";
      const rows = await db
        .select({
          id: orgRequests.id,
          name: orgRequests.name,
          slug: orgRequests.slug,
          segment: orgRequests.segment,
          message: orgRequests.message,
          status: orgRequests.status,
          decisionNote: orgRequests.decisionNote,
          decidedAt: orgRequests.decidedAt,
          createdAt: orgRequests.createdAt,
          requester: { id: user.id, name: user.name, email: user.email, emailVerified: user.emailVerified },
        })
        .from(orgRequests)
        .innerJoin(user, eq(user.id, orgRequests.requestedBy))
        .where(status === "all" ? undefined : eq(orgRequests.status, status))
        .orderBy(desc(orgRequests.createdAt));
      return rows;
    },
    {
      query: t.Object({ status: t.Optional(t.Union([...ORG_REQUEST_STATUSES, "all" as const].map((x) => t.Literal(x)))) }),
      detail: { summary: "Organization requests (platform admin)", tags: ["platform"] },
    },
  )
  .post(
    "/api/platform/org-requests/:id/approve",
    async ({ request, set, params, body }) => {
      const s = await platformAdmin(request, set);
      if ("error" in s) return s;
      const planCode = body.plan ?? "free";
      const [plan] = await db.select({ code: plans.code }).from(plans).where(eq(plans.code, planCode));
      if (!plan) {
        set.status = 400;
        return { error: `unknown plan "${planCode}"` };
      }
      // Claim the request first: two admins approving at once can't create two orgs.
      const [req] = await db
        .update(orgRequests)
        .set({ status: "approved", decidedBy: s.user.id, decidedAt: new Date(), decisionNote: body.note ?? null })
        .where(and(eq(orgRequests.id, params.id), eq(orgRequests.status, "pending")))
        .returning();
      if (!req) {
        set.status = 409;
        return { error: "request is not pending" };
      }
      const reopen = () =>
        db.update(orgRequests).set({ status: "pending", decidedBy: null, decidedAt: null, decisionNote: null }).where(eq(orgRequests.id, req.id));
      let orgId: string;
      try {
        const created = await auth.api.createOrganization({
          body: { name: req.name, slug: req.slug, userId: s.user.id, keepCurrentActiveOrganization: true },
          headers: request.headers,
        });
        if (!created) throw new Error("createOrganization returned nothing");
        orgId = created.id;
      } catch (err) {
        await reopen();
        set.status = 409;
        return { error: `could not create "${req.slug}": ${(err as Error).message}` };
      }
      // Requester becomes the owner; the approving operator (added as creator) leaves.
      await auth.api.addMember({ body: { userId: req.requestedBy, role: "owner", organizationId: orgId } });
      if (req.requestedBy !== s.user.id) {
        await db.delete(member).where(and(eq(member.organizationId, orgId), eq(member.userId, s.user.id)));
      }
      if (planCode !== "free") await setOrgPlan(orgId, planCode);
      await db.update(orgRequests).set({ createdOrgId: orgId }).where(eq(orgRequests.id, req.id));
      const [requester] = await db.select({ email: user.email, name: user.name }).from(user).where(eq(user.id, req.requestedBy));
      if (requester) {
        await sendMail(
          requester.email,
          `zc8: a organização ${req.name} foi aprovada`,
          `Olá ${requester.name},\n\nSua organização "${req.name}" foi criada e você é o proprietário.\nAcesse: ${webUrl()}/${req.slug}\n${body.note ? `\nObservação: ${body.note}\n` : ""}`,
        ).catch((e) => console.error("[org-requests] mail:", e));
      }
      return { id: orgId, slug: req.slug };
    },
    {
      params: t.Object({ id: t.String({ format: "uuid" }) }),
      body: t.Object({ plan: t.Optional(t.String()), note: t.Optional(t.String({ maxLength: 2000 })) }),
      detail: { summary: "Approve: create the org, requester as owner", tags: ["platform"] },
    },
  )
  .post(
    "/api/platform/org-requests/:id/reject",
    async ({ request, set, params, body }) => {
      const s = await platformAdmin(request, set);
      if ("error" in s) return s;
      const [req] = await db
        .update(orgRequests)
        .set({ status: "rejected", decidedBy: s.user.id, decidedAt: new Date(), decisionNote: body.note ?? null })
        .where(and(eq(orgRequests.id, params.id), eq(orgRequests.status, "pending")))
        .returning();
      if (!req) {
        set.status = 409;
        return { error: "request is not pending" };
      }
      const [requester] = await db.select({ email: user.email, name: user.name }).from(user).where(eq(user.id, req.requestedBy));
      if (requester) {
        await sendMail(
          requester.email,
          `zc8: solicitação da organização ${req.name}`,
          `Olá ${requester.name},\n\nSua solicitação da organização "${req.name}" não foi aprovada.${body.note ? `\n\nMotivo: ${body.note}` : ""}`,
        ).catch((e) => console.error("[org-requests] mail:", e));
      }
      return { ok: true };
    },
    {
      params: t.Object({ id: t.String({ format: "uuid" }) }),
      body: t.Object({ note: t.Optional(t.String({ maxLength: 2000 })) }),
      detail: { summary: "Reject an organization request", tags: ["platform"] },
    },
  );
