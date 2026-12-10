// Browser origins the API trusts (CORS + Better Auth's CSRF origin check): the configured
// WEB_ORIGIN list plus https://{every verified custom domain} (DECISIONS.md D17). A white-label
// host serves /api through the edge (same origin, first-party cookies), so its origin must be
// trusted like the platform's own. Refreshed every minute; a newly verified host is usable
// within that.
import { isNotNull } from "drizzle-orm";
import { ownerDb } from "../db/client";
import { orgDomains } from "../db/projects/schema";
import { webOrigins } from "../lib/public-url";

export const staticOrigins = () => webOrigins();

let verified = new Set<string>();
let loadedAt = 0;

async function refresh() {
  try {
    const rows = await ownerDb.select({ h: orgDomains.hostname }).from(orgDomains).where(isNotNull(orgDomains.verifiedAt));
    verified = new Set(rows.map((r) => `https://${r.h}`));
    loadedAt = Date.now();
  } catch (err) {
    console.error("[origins] refresh failed:", (err as Error).message);
  }
}

// Sync check for CORS (served from the cache, refreshed in the background).
export function isTrustedOrigin(origin: string | null | undefined): boolean {
  if (!origin) return false;
  if (Date.now() - loadedAt > 60_000) void refresh();
  return staticOrigins().includes(origin) || verified.has(origin);
}

// Better Auth's trustedOrigins callback.
export async function trustedOrigins(): Promise<string[]> {
  if (Date.now() - loadedAt > 60_000) await refresh();
  return [...staticOrigins(), ...verified];
}
