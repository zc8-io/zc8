// Org API keys (DECISIONS.md D48; table access.api_keys): how an external platform -- a BMS, a
// data lake, a customer's own app -- reads data, follows it live and sends commands without a
// person's session. `Authorization: Bearer zk1_{id}_{secret}`; checked on any replica from
// Postgres (cached 60 s, so a revoked key stops within a minute), the request then runs bound to
// the key's org (RLS) like every other org request.
import { createHash, randomBytes } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { bindTenant, ownerDb } from "../db/client";
import { apiKeys, API_KEY_SCOPES, type ApiKeyScope } from "../db/access/schema";
import { organization } from "../db/auth/schema";
import { forgetPublishable, verifyDevToken } from "./dev-tokens";

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const hex = (uuid: string) => uuid.replaceAll("-", "");
const dashed = (h: string) => `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
const TOKEN = /^zk1_([0-9a-f]{32})_([A-Za-z0-9_-]{32,})$/;

export const parseScopes = (raw: string): ApiKeyScope[] => raw.split(",").filter((s): s is ApiKeyScope => (API_KEY_SCOPES as readonly string[]).includes(s));

// A new key: the token (shown once) and the row to store.
export function newKey(): { id: string; token: string; secretSha256: string } {
  const id = Bun.randomUUIDv7();
  const secret = randomBytes(32).toString("base64url");
  return { id, token: `zk1_${hex(id)}_${secret}`, secretSha256: sha256(secret) };
}

// devices: the devices a browser token (D90, src/access/dev-tokens.ts) may read; null = every device of the org.
export type KeyAccess = { keyId: string; orgId: string; orgSlug: string; scopes: ApiKeyScope[]; devices: string[] | null };
type Cached = { at: number; access: KeyAccess | null };
const cache = new Map<string, Cached>();
const lastTouch = new Map<string, number>();

async function lookup(token: string): Promise<KeyAccess | null> {
  const m = TOKEN.exec(token);
  if (!m) return null;
  const [row] = await ownerDb
    .select({ id: apiKeys.id, orgId: apiKeys.organizationId, secret: apiKeys.secretSha256, scopes: apiKeys.scopes, expiresAt: apiKeys.expiresAt, slug: organization.slug })
    .from(apiKeys)
    .innerJoin(organization, eq(organization.id, apiKeys.organizationId))
    .where(and(eq(apiKeys.id, dashed(m[1]!)), isNull(apiKeys.revokedAt), eq(apiKeys.kind, "secret")));
  if (!row || row.secret !== sha256(m[2]!)) return null;
  if (row.expiresAt && row.expiresAt.getTime() < Date.now()) return null;
  return { keyId: row.id, orgId: row.orgId, orgSlug: row.slug, scopes: parseScopes(row.scopes), devices: null };
}

// The key behind a request (null = no/invalid key). Cached by sha256(token), never the token.
export async function keyFromRequest(request: Request): Promise<KeyAccess | null> {
  const h = request.headers.get("authorization") ?? "";
  let token = h.startsWith("Bearer ") ? h.slice(7).trim() : "";
  // D90: a browser app's 15-minute token -- in the header, or ?access_token= (EventSource can't set headers)
  if (!token) token = new URL(request.url).searchParams.get("access_token") ?? "";
  if (token.startsWith("zt1_")) {
    const d = await verifyDevToken(token);
    return d ? { keyId: d.keyId, orgId: d.orgId, orgSlug: d.orgSlug, scopes: ["read", "stream"], devices: d.devices } : null;
  }
  if (!token.startsWith("zk1_")) return null;
  const k = sha256(token);
  const hit = cache.get(k);
  let access: KeyAccess | null;
  if (hit && Date.now() - hit.at < 60_000) access = hit.access;
  else {
    access = await lookup(token);
    cache.set(k, { at: Date.now(), access });
    if (cache.size > 5000) cache.clear();
  }
  if (access && Date.now() - (lastTouch.get(access.keyId) ?? 0) > 5 * 60_000) {
    lastTouch.set(access.keyId, Date.now());
    void ownerDb.update(apiKeys).set({ lastUsedAt: new Date() }).where(eq(apiKeys.id, access.keyId)).catch(() => {});
  }
  return access;
}

type Set = { status?: number | string };

// Gate for /api/v1: a valid key with `scope`; binds the request to the key's org (RLS).
export async function requireKey(request: Request, set: Set, scope: ApiKeyScope): Promise<KeyAccess | { error: string }> {
  const k = await keyFromRequest(request);
  if (!k) {
    set.status = 401;
    return { error: "a valid API key is required (Authorization: Bearer zk1_...)" };
  }
  if (!k.scopes.includes(scope)) {
    set.status = 403;
    return { error: `this key lacks the "${scope}" scope` };
  }
  await bindTenant(k.orgId);
  return k;
}

// Revocation takes effect at once on this replica (others within the 60 s cache).
export const forgetKeys = () => {
  cache.clear();
  forgetPublishable();
};

// Whether a key may read this device (browser tokens are limited to their key's devices).
export const mayReadDevice = (k: KeyAccess, deviceId: string) => k.devices === null || k.devices.includes(deviceId.toLowerCase());
