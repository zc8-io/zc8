// Origins of every org's SSO provider endpoints (issuer, discovery, authorization, token, JWKS,
// userinfo), for Better Auth's trustedOrigins: the SSO plugin refuses to fetch an origin that
// isn't trusted. Cached a minute, like src/domains/origins.ts.
import { ownerDb as db } from "../db/client";
import { ssoProvider } from "../db/auth/schema";

let cached: string[] = [];
let at = 0;

const ENDPOINTS = ["discoveryEndpoint", "authorizationEndpoint", "tokenEndpoint", "jwksEndpoint", "userInfoEndpoint"] as const;

export async function ssoOrigins(): Promise<string[]> {
  if (Date.now() - at < 60_000) return cached;
  try {
    const rows = await db.select({ issuer: ssoProvider.issuer, oidc: ssoProvider.oidcConfig }).from(ssoProvider);
    const out = new Set<string>();
    for (const r of rows) {
      const urls = [r.issuer];
      try {
        const c = JSON.parse(r.oidc ?? "{}") as Record<string, unknown>;
        for (const k of ENDPOINTS) if (typeof c[k] === "string") urls.push(c[k] as string);
      } catch {
        /* skip an unreadable config */
      }
      for (const u of urls) {
        try {
          const o = new URL(u);
          if (o.protocol === "https:") out.add(o.origin);
        } catch {
          /* not a URL */
        }
      }
    }
    cached = [...out];
    at = Date.now();
  } catch (err) {
    console.error("[sso] origins refresh failed:", (err as Error).message);
  }
  return cached;
}

export const invalidateSsoOrigins = () => {
  at = 0;
};
