// Real better-auth (1.7.22), not a hand-rolled JWT -- see apps/docs/src/content/docs/engineering/nats-changes.md and this
// session's own notes on github.com/rogeriocassares/zc8: that repo's "Better Auth integration"
// is actually its own hand-rolled HS256 JWT + unsalted-SHA-256 passwords, not the npm package.
// Using the real library gets a battle-tested session/cookie model and scrypt password hashing
// for free, and the organization plugin's own org/member/team/teamMember/invitation tables
// replace the need for anything bespoke there.
//
// `trustedOrigins`/`baseURL` matter because the browser (apps/web, a different origin in dev)
// talks to this via fetch with credentials -- Better Auth's own CSRF/cookie rules are origin-
// aware. `advanced.database.generateId: false` keeps using the library's own default ID
// generator rather than overriding it; src/db/auth/schema.ts has no DB-side id default,
// matching that choice.
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { admin, organization } from "better-auth/plugins";
import { sso } from "@better-auth/sso";
import { autoJoin } from "../login/policy";
import { setting } from "../settings/store";
import { ssoOrigins } from "../login/origins";
import { and, eq } from "drizzle-orm";
import { asHookLimit, getOrgLimits, syncPlanApps } from "../billing/limits";
import { plans, subscription } from "../db/billing/schema";
import { stripeBillingPlugin } from "../billing/providers/stripe";
import { projects } from "../db/projects/schema";
import { RESERVED_TEAM_SLUGS } from "@zc8/types";
import { sendMail } from "./mail";
import { slugify } from "./slug";
import { ownerDb as db } from "../db/client";
import { trustedOrigins } from "../domains/origins";
import * as authSchema from "../db/auth/schema";
import { appUrl, secureCookies, webUrl } from "./public-url";

// null unless STRIPE_* keys are set.
const stripePlugin = stripeBillingPlugin();

export const auth = betterAuth({
  // The real address this API is reachable at -- NOT the same thing as the NATS JWT issuer
  // claim apps/api/src/routes/nats.ts signs (that one has to match services/nats-auth's
  // hardcoded stub issuer, "https://app.zc8.test", a separate env var: NATS_JWT_ISSUER).
  // Conflating the two under one APP_URL was an earlier mistake in this same build: Better
  // Auth derives its https-vs-http "is this production" cookie heuristic from baseURL's own
  // protocol, so pointing it at a fake https:// address broke local http://localhost cookies
  // (Secure-flagged cookies are silently dropped by the browser over plain http).
  baseURL: appUrl(),
  // D61: stored (encrypted) in settings.platform, generated on the first start; BETTER_AUTH_SECRET
  // is only the fallback for installs that still set it.
  secret: setting("auth.secret"),
  // WEB_ORIGIN plus verified white-label hosts (src/domains/origins.ts, DECISIONS.md D17).
  // ...plus the origins of the orgs' own sign-in providers (their discovery, token and key
  // endpoints are fetched by the SSO plugin, which only fetches trusted origins).
  trustedOrigins: async () => [...(await trustedOrigins()), ...(await ssoOrigins())],
  database: drizzleAdapter(db, {
    provider: "pg",
    // billing.subscription is the Stripe plugin's "subscription" model (dormant until enabled).
    schema: { ...authSchema, subscription },
    schemaName: "auth",
  }),
  emailAndPassword: {
    enabled: true,
  },
  // Better Auth refuses to accept/reject an invitation from an unverified email (otherwise anyone
  // could sign up with an invitee's address and take the invite) -- so sign-up sends a
  // verification link. The client passes callbackURL (apps/web's accept-invitation page), and
  // verifying signs the user in. Logged instead of mailed without SMTP (src/lib/mail.ts).
  emailVerification: {
    sendOnSignUp: true,
    autoSignInAfterVerification: true,
    sendVerificationEmail: async ({ user, url }) => {
      await sendMail(user.email, "Confirme seu email no zc8", `Olá ${user.name},\n\nConfirme seu email para continuar: ${url}`);
    },
  },
  session: {
    // activeOrganizationId/activeTeamId (src/db/auth/schema.ts's session table) are plugin
    // fields on the session itself, not derived -- the organization plugin's own
    // setActiveOrganization endpoint writes them.
    expiresIn: 60 * 60 * 24 * 7, // 7 days
  },
  advanced: {
    // Explicit, not left to Better Auth's own baseURL-protocol inference -- AUTH_SECURE_COOKIES
    // defaults to "true" (safe default for prod); local compose/dev sets it to "false" since
    // the browser refuses to store/send a Secure-flagged cookie over plain http://localhost.
    useSecureCookies: secureCookies(),
    // Platform identity rule: every id is a UUIDv7 (src/db/auth/schema.ts; apps/docs/src/content/docs/engineering/nats-design.md
    // uses org/team ids as 32-hex subject tokens). The columns are uuid, so this must be one.
    database: {
      generateId: () => Bun.randomUUIDv7(),
    },
  },
  plugins: [
    // Platform super-admin = user.role "admin" (Better Auth's admin-plugin convention; zc8 called
    // it "superAdmin"). Distinct from an *org* admin, which is member.role "admin".
    admin({ defaultRole: "user", adminRoles: ["admin"] }),
    organization({
      // Creating a tenant is platform policy, not a plan feature: platform admins only. Self-service
      // goes through an approved request (src/routes/org-requests.ts, DECISIONS.md D16), so it can't
      // be skipped by calling this plugin's create endpoint directly.
      allowUserToCreateOrganization: (user) => user.role === "admin",
      // Tenant limits come from the org's plan (src/db/billing, src/billing/limits.ts).
      membershipLimit: async (_user, org) => asHookLimit((await getOrgLimits(org.id)).maxMembers),
      // The link lands on apps/web's /accept-invitation/$id (sign in or create an account, then
      // accept). Logged instead of mailed when no SMTP is configured (src/lib/mail.ts).
      sendInvitationEmail: async ({ id, email, organization: org, inviter }) => {
        const link = `${webUrl()}/accept-invitation/${id}`;
        await sendMail(
          email,
          `Convite para ${org.name} no zc8`,
          `${inviter.user.name} convidou você para a organização ${org.name}.\n\nAceite em: ${link}`,
        );
      },
      organizationHooks: {
        // Every new tenant starts on the free plan with that plan's apps installed. Platform
        // admins change the plan afterwards (/api/platform/orgs/:id/plan).
        afterCreateOrganization: async ({ organization: org }) => {
          const [existing] = await db.select().from(subscription).where(eq(subscription.referenceId, org.id)).limit(1);
          if (!existing) {
            const [free] = await db.select().from(plans).where(eq(plans.code, "free"));
            if (free) await db.insert(subscription).values({ plan: "free", referenceId: org.id, status: "active", periodStart: new Date() });
          }
          await syncPlanApps(org.id);
        },
        // A Better Auth team always gets its projects companion row (URL slug + display name),
        // so teams created from the admin console route immediately. Slug collisions within the
        // org get a numeric suffix.
        afterCreateTeam: async ({ team, organization: org }) => {
          // A reserved segment (app/console route at the same URL level) gets a "-team" suffix.
          const base = RESERVED_TEAM_SLUGS.has(slugify(team.name)) ? `${slugify(team.name)}-team` : slugify(team.name);
          let slug = base;
          for (let i = 2; ; i++) {
            const [taken] = await db
              .select({ id: projects.id })
              .from(projects)
              .where(and(eq(projects.organizationId, org.id), eq(projects.slug, slug)))
              .limit(1);
            if (!taken) break;
            slug = `${base}-${i}`;
          }
          await db
            .insert(projects)
            .values({ id: team.id, organizationId: org.id, slug, displayName: { pt: team.name, en: team.name } })
            .onConflictDoNothing();
        },
      },
      // defaultTeam.enabled defaults to true -- the org plugin auto-creates a team named
      // after the organization itself on createOrganization, which isn't wanted here: the
      // explicit scripts/seed-auth.ts createTeam("racing") call is the only team meant
      // to exist. Found by inspecting the actual rows after seeding (2 teams, the user joined
      // to the auto one, not racing) rather than assuming the defaults.
      teams: {
        enabled: true,
        defaultTeam: { enabled: false },
        maximumTeams: async ({ organizationId }) => asHookLimit((await getOrgLimits(organizationId)).maxTeams),
      },
    }),
    // Each org's own sign-in (D61, src/login): providers are rows written only by apps/api's admin
    // route (src/routes/admin-login.ts) -- the plugin's own register/update/delete endpoints are
    // closed (providersLimit 0, guardProviderMutation), so nobody can attach a provider to an email
    // domain from the client. Domain ownership (TXT record) is verified by that route too; a
    // verified domain is what lets an SSO sign-in link to an existing account with that email.
    sso({
      providersLimit: 0,
      guardProviderMutation: () => {
        throw new Error("SSO providers are managed in the org admin console");
      },
      domainVerification: { enabled: true, tokenPrefix: "zc8-sso" },
      organizationProvisioning: { disabled: true },
      provisionUserOnEveryLogin: true,
      provisionUser: async ({ user, provider }) => autoJoin(user, provider as never),
    }),
    // Paid self-service via Stripe -- only when STRIPE_* keys are set (src/billing/providers/stripe.ts).
    ...(stripePlugin ? [stripePlugin] : []),
  ],
});

export type Auth = typeof auth;
