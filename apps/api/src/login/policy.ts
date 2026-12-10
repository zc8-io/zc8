// Each org decides how its people sign in (DECISIONS.md D61): its own Microsoft Entra ID, Google
// or other OIDC provider (auth.sso_provider, @better-auth/sso), whether email + password is still
// offered, whether SSO is required to open the org, and whether people from its verified email
// domains join it automatically on their first SSO sign-in.
//
// The login page asks GET /api/public/orgs/:slug/login what to show (zc8.example.com/imt -> IMT's
// methods; zc8.io/fsaelive -> fsaelive's; a white-label domain -> its org's). Enforcement is
// server-side: with requireSso, an org membership only counts (getMeContext, requireOrgAdmin)
// once the user's account is linked to one of the org's providers. Owners are exempt, so a
// misconfigured provider can't lock the org out of its own console; so are platform admins.
import { and, count, eq, inArray } from "drizzle-orm";
import { getOrgLimits } from "../billing/limits";
import { ownerDb as db } from "../db/client";
import { account, member, ssoProvider } from "../db/auth/schema";
import { orgJson, saveOrgSetting } from "../settings/store";

export type LoginPolicy = { password: boolean; requireSso: boolean; autoJoin: boolean };
export const DEFAULT_POLICY: LoginPolicy = { password: true, requireSso: false, autoJoin: false };

export type ProviderKind = "microsoft" | "google" | "oidc";
export type OrgProvider = { providerId: string; kind: ProviderKind; issuer: string; domain: string; domainVerified: boolean; clientId: string };

export function providerKind(issuer: string): ProviderKind {
  const host = (() => {
    try {
      return new URL(issuer).hostname;
    } catch {
      return "";
    }
  })();
  if (host === "login.microsoftonline.com" || host.endsWith(".ciamlogin.com")) return "microsoft";
  if (host === "accounts.google.com") return "google";
  return "oidc";
}

const cache = new Map<string, { at: number; policy: LoginPolicy; providers: OrgProvider[] }>();
export const invalidateLoginPolicy = (orgId?: string) => (orgId ? cache.delete(orgId) : cache.clear());

export async function orgLogin(orgId: string): Promise<{ policy: LoginPolicy; providers: OrgProvider[] }> {
  const hit = cache.get(orgId);
  if (hit && Date.now() - hit.at < 30_000) return hit;
  const [stored, rows] = await Promise.all([
    orgJson<Partial<LoginPolicy>>(orgId, "auth.login"),
    db.select().from(ssoProvider).where(eq(ssoProvider.organizationId, orgId)),
  ]);
  const providers = rows.map((r) => {
    let clientId = "";
    try {
      clientId = (JSON.parse(r.oidcConfig ?? "{}") as { clientId?: string }).clientId ?? "";
    } catch {
      /* unreadable config: shown without a client id */
    }
    return { providerId: r.providerId, kind: providerKind(r.issuer), issuer: r.issuer, domain: r.domain, domainVerified: !!r.domainVerified, clientId };
  });
  const policy = { ...DEFAULT_POLICY, ...(stored ?? {}) };
  const entry = { at: Date.now(), policy, providers };
  cache.set(orgId, entry);
  return entry;
}

export async function saveLoginPolicy(orgId: string, policy: LoginPolicy, userId: string) {
  await saveOrgSetting(orgId, "auth.login", policy, userId);
  invalidateLoginPolicy(orgId);
}

// Orgs (of `orgIds`) this user may NOT open yet because they require SSO the user hasn't used.
export async function ssoBlockedOrgs(userId: string, memberships: { orgId: string; role: string }[], platformAdmin: boolean): Promise<Set<string>> {
  const blocked = new Set<string>();
  if (platformAdmin) return blocked;
  const strict: { orgId: string; providerIds: string[] }[] = [];
  for (const m of memberships) {
    if (m.role === "owner") continue;
    const { policy, providers } = await orgLogin(m.orgId);
    if (!policy.requireSso) continue;
    strict.push({ orgId: m.orgId, providerIds: providers.map((p) => p.providerId) });
  }
  if (!strict.length) return blocked;
  const all = strict.flatMap((s) => s.providerIds);
  const linked = all.length
    ? new Set(
        (await db.select({ p: account.providerId }).from(account).where(and(eq(account.userId, userId), inArray(account.providerId, all)))).map((r) => r.p),
      )
    : new Set<string>();
  for (const s of strict) if (!s.providerIds.some((p) => linked.has(p))) blocked.add(s.orgId);
  return blocked;
}

// @better-auth/sso provisionUser: on an SSO sign-in through an org's provider, join that org when
// it allows it and the email belongs to the provider's verified domain(s). Never raises a role.
export async function autoJoin(user: { id: string; email: string }, provider: { organizationId?: string | null; domain?: string; domainVerified?: boolean | null }) {
  const orgId = provider.organizationId;
  if (!orgId || !provider.domainVerified || !provider.domain) return;
  const { policy } = await orgLogin(orgId);
  if (!policy.autoJoin) return;
  const emailDomain = user.email.split("@")[1]?.toLowerCase() ?? "";
  const domains = provider.domain.split(",").map((d) => d.trim().toLowerCase()).filter(Boolean);
  if (!domains.some((d) => emailDomain === d || emailDomain.endsWith(`.${d}`))) return;
  const [already] = await db.select({ id: member.id }).from(member).where(and(eq(member.organizationId, orgId), eq(member.userId, user.id)));
  if (already) return;
  const { maxMembers } = await getOrgLimits(orgId);
  if (maxMembers >= 0) {
    const [{ n }] = await db.select({ n: count() }).from(member).where(eq(member.organizationId, orgId));
    if (n >= maxMembers) {
      console.warn(`[login] auto-join skipped: org ${orgId} is at its plan's member limit`);
      return;
    }
  }
  await db.insert(member).values({ organizationId: orgId, userId: user.id, role: "member" }).onConflictDoNothing();
}
