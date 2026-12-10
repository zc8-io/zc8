// D61 admin routes: what used to be environment variables, edited in the UI.
//
//   Org owners/admins (/{org}/admin > Sign-in, > Integrations' keys):
//     GET    /api/orgs/:org/admin/login                       policy + providers + callback URL + TXT records
//     PUT    /api/orgs/:org/admin/login/policy                { password, requireSso, autoJoin }
//     POST   /api/orgs/:org/admin/login/providers             { kind, tenantId?, issuer?, clientId, clientSecret, domain }
//     PATCH  /api/orgs/:org/admin/login/providers/:pid        { clientId?, clientSecret?, domain? }
//     DELETE /api/orgs/:org/admin/login/providers/:pid
//     POST   /api/orgs/:org/admin/login/providers/:pid/verify { force? }  TXT check (force: platform admins)
//     GET    /api/orgs/:org/admin/settings                    the org's own keys (secrets as "set" only)
//     PUT    /api/orgs/:org/admin/settings                    { values: { key: string | null } }
//   Members:
//     GET    /api/orgs/:org/config                            the org's Google Maps key/map id (else the platform's)
//   Anyone (login page):
//     GET    /api/public/orgs/:org/login                      which sign-in methods to show
//   Platform admins (/admin > Settings):
//     GET    /api/platform/settings
//     PUT    /api/platform/settings                           { values: { key: string | null } }
import { Elysia, t } from "elysia";
import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { ownerDb as db } from "../db/client";
import { member, organization, ssoProvider } from "../db/auth/schema";
import { auth } from "../lib/auth";
import { appUrl } from "../lib/public-url";
import { busPublish } from "../lib/bus";
import { oneOf } from "../lib/one-of";
import { requireOrgAdmin } from "../access/org-admin";
import { requirePlatformAdmin } from "./platform";
import { invalidateContext } from "../access/guard";
import { verifyDomainTxt } from "../domains/verify";
import { invalidateLoginPolicy, orgLogin, saveLoginPolicy, type LoginPolicy } from "../login/policy";
import { invalidateSsoOrigins } from "../login/origins";
import { ORG_SETTINGS, orgDef, PLATFORM_SETTINGS, platformDef } from "../settings/catalog";
import { orgSetting, orgSettingIsOwn, saveOrgSetting, savePlatformSetting, setting, settingSource } from "../settings/store";

const callbackBase = () => `${appUrl().replace(/\/$/, "")}/api/auth/sso/callback/`;

// The TXT value that proves an org controls an email domain for one provider. Derived, not
// stored: the same inputs always give the same value, and nobody can guess it without the
// platform's auth secret.
const txtToken = (providerId: string, domain: string) =>
  createHash("sha256").update(`zc8-sso:${providerId}:${domain}:${setting("auth.secret") ?? ""}`).digest("hex").slice(0, 32);

const domainsOf = (d: string) => d.split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
const DOMAIN_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

function issuerFor(kind: "microsoft" | "google" | "oidc", tenantId?: string, issuer?: string): string | null {
  if (kind === "google") return "https://accounts.google.com";
  if (kind === "microsoft") {
    const tid = (tenantId ?? "").trim();
    // A tenant id (GUID) or a verified tenant domain; never "common"/"organizations": the token's
    // issuer must name one tenant, or anyone's Microsoft account would pass.
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(tid) && !DOMAIN_RE.test(tid.toLowerCase())) return null;
    return `https://login.microsoftonline.com/${tid}/v2.0`;
  }
  const iss = (issuer ?? "").trim().replace(/\/$/, "");
  try {
    return new URL(iss).protocol === "https:" ? iss : null;
  } catch {
    return null;
  }
}

type Discovery = {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  userinfo_endpoint?: string;
  token_endpoint_auth_methods_supported?: string[];
};

// Fetch the provider's OpenID configuration once, at registration, and store every endpoint: the
// plugin then never has to discover at sign-in, and src/login/origins.ts knows every origin.
async function discover(issuer: string): Promise<Discovery> {
  const url = `${issuer}/.well-known/openid-configuration`;
  const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  const d = (await res.json()) as Discovery;
  if (!d.authorization_endpoint || !d.token_endpoint || !d.jwks_uri) throw new Error(`${url} is missing endpoints`);
  for (const u of [d.authorization_endpoint, d.token_endpoint, d.jwks_uri, d.userinfo_endpoint].filter(Boolean) as string[]) {
    if (new URL(u).protocol !== "https:") throw new Error(`${u} is not https`);
  }
  return d;
}

function oidcConfig(issuer: string, d: Discovery, clientId: string, clientSecret: string) {
  const methods = d.token_endpoint_auth_methods_supported ?? ["client_secret_basic"];
  return JSON.stringify({
    issuer: d.issuer || issuer,
    pkce: true,
    clientId,
    clientSecret,
    discoveryEndpoint: `${issuer}/.well-known/openid-configuration`,
    authorizationEndpoint: d.authorization_endpoint,
    tokenEndpoint: d.token_endpoint,
    jwksEndpoint: d.jwks_uri,
    userInfoEndpoint: d.userinfo_endpoint,
    tokenEndpointAuthentication: methods.includes("client_secret_post") && !methods.includes("client_secret_basic") ? "client_secret_post" : "client_secret_basic",
    // Google rejects offline_access (the plugin's default adds it); nobody here needs refresh tokens.
    scopes: ["openid", "email", "profile"],
  });
}

async function loginView(orgId: string, orgSlug: string) {
  const { policy, providers } = await orgLogin(orgId);
  return {
    policy,
    callbackBase: callbackBase(),
    providers: providers.map((p) => ({
      ...p,
      callbackUrl: `${callbackBase()}${p.providerId}`,
      txt: domainsOf(p.domain).map((d) => ({ domain: d, name: `_zc8-verify.${d}`, value: `zc8-verify=${txtToken(p.providerId, d)}` })),
    })),
    loginUrl: `${appUrl().replace(/\/api\/?$/, "")}/login?org=${orgSlug}`,
  };
}

function changed(orgId: string) {
  invalidateLoginPolicy(orgId);
  invalidateSsoOrigins();
  invalidateContext();
  busPublish("settings.changed", { orgId });
}

const policyBody = t.Object({ password: t.Boolean(), requireSso: t.Boolean(), autoJoin: t.Boolean() });
const providerBody = t.Object({
  kind: oneOf(["microsoft", "google", "oidc"] as const),
  tenantId: t.Optional(t.String({ maxLength: 200 })),
  issuer: t.Optional(t.String({ maxLength: 500 })),
  clientId: t.String({ minLength: 1, maxLength: 300 }),
  clientSecret: t.String({ minLength: 1, maxLength: 2000 }),
  domain: t.String({ minLength: 3, maxLength: 500 }),
});

function cleanDomains(input: string): string | null {
  const ds = domainsOf(input);
  if (!ds.length || ds.some((d) => !DOMAIN_RE.test(d))) return null;
  return [...new Set(ds)].join(",");
}

export const adminLoginRoutes = new Elysia()
  // ------------------------------------------------------------------ public
  .get(
    "/api/public/orgs/:org/login",
    async ({ params, set }) => {
      const [org] = await db.select({ id: organization.id, slug: organization.slug, name: organization.name }).from(organization).where(eq(organization.slug, params.org.toLowerCase()));
      if (!org) {
        set.status = 404;
        return { error: "unknown organization" };
      }
      const { policy, providers } = await orgLogin(org.id);
      const usable = providers.filter((p) => p.domainVerified).map((p) => ({ providerId: p.providerId, kind: p.kind }));
      // Password stays available when no provider works yet, so a half-configured org isn't a wall.
      return { org: { slug: org.slug, name: org.name }, password: policy.password || usable.length === 0, providers: usable };
    },
    { params: t.Object({ org: t.String() }), detail: { summary: "Sign-in methods an org offers", tags: ["public"] } },
  )
  // ------------------------------------------------------------------ members
  .get(
    "/api/orgs/:org/config",
    async ({ request, params, set }) => {
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session) {
        set.status = 401;
        return { error: "sign in required" };
      }
      const [org] = await db.select({ id: organization.id }).from(organization).where(eq(organization.slug, params.org.toLowerCase()));
      const isAdmin = (session.user as { role?: string }).role === "admin";
      const [m] = org ? await db.select({ id: member.id }).from(member).where(and(eq(member.organizationId, org.id), eq(member.userId, session.user.id))) : [];
      if (!org || (!m && !isAdmin)) {
        set.status = 404;
        return { error: "not found" };
      }
      return {
        googleMapsApiKey: (await orgSetting(org.id, "maps.googleApiKey")) ?? "",
        googleMapId: (await orgSetting(org.id, "maps.googleMapId")) ?? "DEMO_MAP_ID",
      };
    },
    { params: t.Object({ org: t.String() }), detail: { summary: "Runtime config for one org (Maps key)", tags: ["config"] } },
  )
  // ------------------------------------------------------------------ org admin: sign-in
  .get(
    "/api/orgs/:org/admin/login",
    async ({ request, params, set }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      return { ...(await loginView(ctx.org.id, ctx.org.slug)), isPlatformAdmin: ctx.isPlatformAdmin };
    },
    { params: t.Object({ org: t.String() }), detail: { summary: "Org sign-in settings", tags: ["admin"] } },
  )
  .put(
    "/api/orgs/:org/admin/login/policy",
    async ({ request, params, body, set }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      const { providers } = await orgLogin(ctx.org.id);
      const working = providers.some((p) => p.domainVerified);
      if ((body.requireSso || !body.password) && !working) {
        set.status = 400;
        return { error: "add and verify a sign-in provider first" };
      }
      await saveLoginPolicy(ctx.org.id, body as LoginPolicy, ctx.userId);
      changed(ctx.org.id);
      return loginView(ctx.org.id, ctx.org.slug);
    },
    { params: t.Object({ org: t.String() }), body: policyBody, detail: { summary: "Set the org's sign-in policy", tags: ["admin"] } },
  )
  .post(
    "/api/orgs/:org/admin/login/providers",
    async ({ request, params, body, set }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      const issuer = issuerFor(body.kind, body.tenantId, body.issuer);
      if (!issuer) {
        set.status = 400;
        return { error: body.kind === "microsoft" ? "a tenant id (GUID) or tenant domain is required" : "an https issuer URL is required" };
      }
      const domain = cleanDomains(body.domain);
      if (!domain) {
        set.status = 400;
        return { error: "one or more email domains, comma separated (e.g. example.edu)" };
      }
      let d: Discovery;
      try {
        d = await discover(issuer);
      } catch (err) {
        set.status = 400;
        return { error: `couldn't read the provider's configuration: ${(err as Error).message}` };
      }
      let providerId = `${ctx.org.slug}-${body.kind}`;
      for (let i = 2; ; i++) {
        const [taken] = await db.select({ id: ssoProvider.id }).from(ssoProvider).where(eq(ssoProvider.providerId, providerId));
        if (!taken) break;
        providerId = `${ctx.org.slug}-${body.kind}-${i}`;
      }
      await db.insert(ssoProvider).values({
        issuer: d.issuer || issuer,
        oidcConfig: oidcConfig(issuer, d, body.clientId.trim(), body.clientSecret.trim()),
        userId: ctx.userId,
        providerId,
        organizationId: ctx.org.id,
        domain,
        domainVerified: false,
      });
      changed(ctx.org.id);
      return loginView(ctx.org.id, ctx.org.slug);
    },
    { params: t.Object({ org: t.String() }), body: providerBody, detail: { summary: "Add a sign-in provider", tags: ["admin"] } },
  )
  .patch(
    "/api/orgs/:org/admin/login/providers/:pid",
    async ({ request, params, body, set }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      const [p] = await db.select().from(ssoProvider).where(and(eq(ssoProvider.providerId, params.pid), eq(ssoProvider.organizationId, ctx.org.id)));
      if (!p) {
        set.status = 404;
        return { error: "not found" };
      }
      const cfg = JSON.parse(p.oidcConfig ?? "{}") as Record<string, unknown>;
      if (body.clientId) cfg.clientId = body.clientId.trim();
      if (body.clientSecret) cfg.clientSecret = body.clientSecret.trim();
      const patch: Partial<typeof ssoProvider.$inferInsert> = { oidcConfig: JSON.stringify(cfg) };
      if (body.domain !== undefined) {
        const domain = cleanDomains(body.domain);
        if (!domain) {
          set.status = 400;
          return { error: "one or more email domains, comma separated (e.g. example.edu)" };
        }
        if (domain !== p.domain) Object.assign(patch, { domain, domainVerified: false });
      }
      await db.update(ssoProvider).set(patch).where(eq(ssoProvider.id, p.id));
      changed(ctx.org.id);
      return loginView(ctx.org.id, ctx.org.slug);
    },
    {
      params: t.Object({ org: t.String(), pid: t.String() }),
      body: t.Object({ clientId: t.Optional(t.String({ maxLength: 300 })), clientSecret: t.Optional(t.String({ maxLength: 2000 })), domain: t.Optional(t.String({ maxLength: 500 })) }),
      detail: { summary: "Change a sign-in provider", tags: ["admin"] },
    },
  )
  .delete(
    "/api/orgs/:org/admin/login/providers/:pid",
    async ({ request, params, set }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      const { policy, providers } = await orgLogin(ctx.org.id);
      const rest = providers.filter((p) => p.providerId !== params.pid && p.domainVerified);
      if ((policy.requireSso || !policy.password) && rest.length === 0) {
        set.status = 400;
        return { error: "turn password sign-in back on (and SSO-required off) before removing the last provider" };
      }
      await db.delete(ssoProvider).where(and(eq(ssoProvider.providerId, params.pid), eq(ssoProvider.organizationId, ctx.org.id)));
      changed(ctx.org.id);
      return loginView(ctx.org.id, ctx.org.slug);
    },
    { params: t.Object({ org: t.String(), pid: t.String() }), detail: { summary: "Remove a sign-in provider", tags: ["admin"] } },
  )
  .post(
    "/api/orgs/:org/admin/login/providers/:pid/verify",
    async ({ request, params, body, set }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      const [p] = await db.select().from(ssoProvider).where(and(eq(ssoProvider.providerId, params.pid), eq(ssoProvider.organizationId, ctx.org.id)));
      if (!p) {
        set.status = 404;
        return { error: "not found" };
      }
      if (!(body?.force && ctx.isPlatformAdmin)) {
        for (const d of domainsOf(p.domain)) {
          const r = await verifyDomainTxt(d, txtToken(p.providerId, d));
          if (!r.ok) {
            set.status = 400;
            return { error: r.error };
          }
        }
      }
      await db.update(ssoProvider).set({ domainVerified: true }).where(eq(ssoProvider.id, p.id));
      changed(ctx.org.id);
      return loginView(ctx.org.id, ctx.org.slug);
    },
    {
      params: t.Object({ org: t.String(), pid: t.String() }),
      body: t.Optional(t.Object({ force: t.Optional(t.Boolean()) })),
      detail: { summary: "Verify a provider's email domain (TXT record)", tags: ["admin"] },
    },
  )
  // ------------------------------------------------------------------ org admin: keys
  .get(
    "/api/orgs/:org/admin/settings",
    async ({ request, params, set }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      return {
        settings: await Promise.all(
          ORG_SETTINGS.map(async (d) => {
            const own = await orgSettingIsOwn(ctx.org.id, d.key);
            const value = d.kind === "secret" ? null : own ? ((await orgSetting(ctx.org.id, d.key)) ?? null) : null;
            const inherited = !own && d.fallback ? settingSource(d.fallback) !== "unset" : false;
            return { key: d.key, group: d.group, kind: d.kind, own, value, inherited };
          }),
        ),
      };
    },
    { params: t.Object({ org: t.String() }), detail: { summary: "The org's own keys", tags: ["admin"] } },
  )
  .put(
    "/api/orgs/:org/admin/settings",
    async ({ request, params, body, set }) => {
      const ctx = await requireOrgAdmin(request, set, params.org);
      if ("error" in ctx) return ctx;
      for (const [key, value] of Object.entries(body.values)) {
        const d = orgDef(key);
        if (!d) {
          set.status = 400;
          return { error: `unknown setting ${key}` };
        }
        await saveOrgSetting(ctx.org.id, key, value === null ? null : value.trim(), ctx.userId, d.kind === "secret");
      }
      busPublish("settings.changed", { orgId: ctx.org.id });
      return { ok: true };
    },
    {
      params: t.Object({ org: t.String() }),
      body: t.Object({ values: t.Record(t.String(), t.Union([t.String({ maxLength: 4000 }), t.Null()])) }),
      detail: { summary: "Set the org's own keys", tags: ["admin"] },
    },
  )
  // ------------------------------------------------------------------ platform admin
  .get(
    "/api/platform/settings",
    async ({ request, set }) => {
      const ctx = await requirePlatformAdmin(request, set);
      if ("error" in ctx) return ctx;
      return {
        settings: PLATFORM_SETTINGS.filter((d) => !d.internal).map((d) => {
          const source = settingSource(d.key);
          return {
            key: d.key,
            group: d.group,
            kind: d.kind,
            restart: !!d.restart,
            env: (d.env ?? []).map((e) => e.replace(/^file:/, "")),
            source,
            // Secrets are never sent back, only whether one is set.
            value: d.kind === "secret" ? null : (setting(d.key) ?? null),
          };
        }),
      };
    },
    { detail: { summary: "Platform settings", tags: ["platform"] } },
  )
  .put(
    "/api/platform/settings",
    async ({ request, body, set }) => {
      const ctx = await requirePlatformAdmin(request, set);
      if ("error" in ctx) return ctx;
      for (const [key, value] of Object.entries(body.values)) {
        const d = platformDef(key);
        if (!d || d.internal) {
          set.status = 400;
          return { error: `unknown setting ${key}` };
        }
        await savePlatformSetting(key, value === null ? null : value.trim(), ctx.session.user.id);
      }
      busPublish("settings.changed", {});
      return { ok: true };
    },
    {
      body: t.Object({ values: t.Record(t.String(), t.Union([t.String({ maxLength: 20000 }), t.Null()])) }),
      detail: { summary: "Change platform settings", tags: ["platform"] },
    },
  );
