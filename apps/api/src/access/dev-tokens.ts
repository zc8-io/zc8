// D90: browser apps. A publishable key (zpk1_{id}, kind "publishable" in access.api_keys) is public -- it ships in
// the app's JavaScript -- so it can do nothing by itself: POST /api/v1/token exchanges it, from one of the key's
// allowed origins (the browser sets Origin; a script could fake it, which is why the key is read-only and limited
// to chosen devices), for a token valid 15 minutes: zt1_{payload}.{hmac}. The token reads latest values, history
// and the live stream of those devices only (scopes read + stream); the SDK renews it before it expires.
// Revoking the key stops new tokens at once and existing ones within a minute (the key is re-checked, cached 60 s).
import { createHmac, timingSafeEqual } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { ownerDb } from "../db/client";
import { apiKeys } from "../db/access/schema";
import { organization } from "../db/auth/schema";
import { setting } from "../settings/store";

export const DEV_TOKEN_TTL_MS = 15 * 60_000;
const PUBLISHABLE = /^zpk1_([0-9a-f]{32})$/;
const dashed = (h: string) => `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
const b64 = (s: string) => Buffer.from(s).toString("base64url");

function signingKey(): Buffer {
  const secret = setting("auth.secret") ?? process.env.SECRETS_KEY;
  if (!secret) throw new Error("no signing secret (auth.secret)");
  return createHmac("sha256", secret).update("zc8-dev-token-v1").digest();
}
const sign = (payload: string) => createHmac("sha256", signingKey()).update(payload).digest("base64url");

export type PublishableKey = { id: string; orgId: string; orgSlug: string; origins: string[]; deviceIds: string[] | null };

export const parseOrigins = (raw: string | null | undefined) =>
  (raw ?? "")
    .split(",")
    .map((o) => o.trim().replace(/\/+$/, ""))
    .filter(Boolean);

async function loadKey(id: string): Promise<PublishableKey | null> {
  const [row] = await ownerDb
    .select({ id: apiKeys.id, orgId: apiKeys.organizationId, origins: apiKeys.origins, deviceIds: apiKeys.deviceIds, expiresAt: apiKeys.expiresAt, slug: organization.slug })
    .from(apiKeys)
    .innerJoin(organization, eq(organization.id, apiKeys.organizationId))
    .where(and(eq(apiKeys.id, id), eq(apiKeys.kind, "publishable"), isNull(apiKeys.revokedAt)));
  if (!row || (row.expiresAt && row.expiresAt.getTime() < Date.now())) return null;
  return { id: row.id, orgId: row.orgId, orgSlug: row.slug, origins: parseOrigins(row.origins), deviceIds: row.deviceIds ?? null };
}

const keyCache = new Map<string, { at: number; key: PublishableKey | null }>();
async function cachedKey(id: string) {
  const hit = keyCache.get(id);
  if (hit && Date.now() - hit.at < 60_000) return hit.key;
  const key = await loadKey(id);
  keyCache.set(id, { at: Date.now(), key });
  if (keyCache.size > 5000) keyCache.clear();
  return key;
}
export const forgetPublishable = () => {
  keyCache.clear();
  void refreshOrigins();
};

export type ExchangeResult = { token: string; expiresAt: number; devices: string[] | null } | { error: string; status: number };

export async function exchange(publishable: string, origin: string | null): Promise<ExchangeResult> {
  const m = PUBLISHABLE.exec(publishable.trim());
  if (!m) return { status: 401, error: "not a publishable key (zpk1_...)" };
  const key = await cachedKey(dashed(m[1]!));
  if (!key) return { status: 401, error: "unknown or revoked key" };
  const o = (origin ?? "").replace(/\/+$/, "");
  if (!o || !key.origins.includes(o)) return { status: 403, error: `origin ${o || "(none)"} isn't allowed for this key (Administration › Developers)` };
  const exp = Date.now() + DEV_TOKEN_TTL_MS;
  const payload = b64(JSON.stringify({ k: key.id, o: key.orgId, exp }));
  return { token: `zt1_${payload}.${sign(payload)}`, expiresAt: exp, devices: key.deviceIds };
}

export type DevTokenAccess = { keyId: string; orgId: string; orgSlug: string; devices: string[] | null };

// A zt1_ token -> what it may read; null = invalid, expired or its key was revoked.
export async function verifyDevToken(token: string): Promise<DevTokenAccess | null> {
  if (!token.startsWith("zt1_")) return null;
  const [payload, sig] = token.slice(4).split(".");
  if (!payload || !sig) return null;
  const want = Buffer.from(sign(payload));
  const got = Buffer.from(sig);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  let p: { k: string; o: string; exp: number };
  try {
    p = JSON.parse(Buffer.from(payload, "base64url").toString());
  } catch {
    return null;
  }
  if (!(p.exp > Date.now())) return null;
  const key = await cachedKey(p.k);
  if (!key || key.orgId !== p.o) return null;
  return { keyId: key.id, orgId: key.orgId, orgSlug: key.orgSlug, devices: key.deviceIds };
}

// CORS for /api/v1: every origin some publishable key allows. The CORS plugin asks synchronously, so the set is
// cached and refreshed in the background every minute (a new key's origin works within a minute, at once on the
// replica that created it -- forgetPublishable refreshes).
let originsCache: { at: number; set: Set<string> } | null = null;
let refreshing = false;
async function refreshOrigins() {
  if (refreshing) return;
  refreshing = true;
  try {
    const rows = await ownerDb.select({ origins: apiKeys.origins }).from(apiKeys).where(and(eq(apiKeys.kind, "publishable"), isNull(apiKeys.revokedAt)));
    originsCache = { at: Date.now(), set: new Set(rows.flatMap((r) => parseOrigins(r.origins))) };
  } catch {
    /* keep the old set */
  } finally {
    refreshing = false;
  }
}
export function isDeveloperOrigin(origin: string | null): boolean {
  if (!originsCache || Date.now() - originsCache.at > 60_000) void refreshOrigins();
  return !!origin && !!originsCache?.set.has(origin.replace(/\/+$/, ""));
}
