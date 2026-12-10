// Reads settings.platform / settings.org (DECISIONS.md D61). Platform values are loaded once
// before anything else starts (top-level await below), so callers read them synchronously with
// `setting(key)`; they are re-read every 30 s and at once on every replica when an admin saves
// (replica bus `api.settings.changed`). Org values are read on demand, cached 30 s.
//
// The environment keeps two values: DATABASE_URL (to reach this table) and SECRETS_KEY (to
// decrypt the secrets in it -- kept out of the database on purpose: a dump of the database alone
// must not reveal them).
import { readFileSync } from "node:fs";
import { and, eq } from "drizzle-orm";
import { ownerDb } from "../db/client";
import { orgSettings, platformSettings } from "../db/settings/schema";
import { decryptSecret, encryptSecret } from "../lib/secrets";
import { orgDef, platformDef, PLATFORM_SETTINGS, type SettingDef } from "./catalog";

type Row = { key: string; value: unknown; secret: string | null };

let rows = new Map<string, Row>();
let loadedAt = 0;
const listeners = new Set<() => void>();

function envValue(def: SettingDef | undefined): string | undefined {
  for (const name of def?.env ?? []) {
    if (name.startsWith("file:")) {
      const path = process.env[name.slice(5)];
      if (!path) continue;
      try {
        return readFileSync(path, "utf8");
      } catch {
        continue;
      }
    }
    const v = process.env[name];
    if (v !== undefined && v !== "") return v;
  }
  return undefined;
}

function rowValue(row: Row | undefined): string | undefined {
  if (!row) return undefined;
  if (row.secret) {
    try {
      return decryptSecret(row.secret);
    } catch (err) {
      console.error(`[settings] ${row.key}: can't decrypt (wrong SECRETS_KEY?): ${(err as Error).message}`);
      return undefined;
    }
  }
  // Plain values are stored as {"v": "..."} (a bare JSON string scalar doesn't round-trip through
  // the bun-sql jsonb helper); JSON-valued org settings (auth.login) are objects without "v".
  const v = (row.value as { v?: unknown } | null)?.v;
  if (v === null || v === undefined || v === "") return undefined;
  return String(v);
}

async function load() {
  try {
    const r = await ownerDb.select({ key: platformSettings.key, value: platformSettings.value, secret: platformSettings.secret }).from(platformSettings);
    rows = new Map(r.map((x) => [x.key, x]));
    loadedAt = Date.now();
    for (const l of listeners) l();
  } catch (err) {
    // Before the first migration the table doesn't exist: run on the environment alone.
    const msg = (err as Error & { cause?: Error }).cause?.message ?? (err as Error).message;
    if (!/does not exist/.test(msg)) console.error(`[settings] load failed: ${msg}`);
    loadedAt = Date.now();
  }
}

// The value of a platform setting: database row, then the old variable, then the default.
export function setting(key: string): string | undefined {
  if (Date.now() - loadedAt > 30_000) void load();
  const def = platformDef(key);
  if (def?.envFirst) return envValue(def) ?? rowValue(rows.get(key)) ?? def.default;
  return rowValue(rows.get(key)) ?? envValue(def) ?? def?.default;
}

// Where a platform value comes from, for the admin form (never the value of a secret).
export function settingSource(key: string): "database" | "environment" | "default" | "unset" {
  const def = platformDef(key);
  if (rowValue(rows.get(key)) !== undefined) return "database";
  if (envValue(def) !== undefined) return "environment";
  return def?.default !== undefined ? "default" : "unset";
}

// Called after a value changes here or on another replica (e.g. rebuild an SMTP client).
export function onSettingsChange(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export const reloadSettings = load;

// Save (or clear, with value null/"") a platform setting.
export async function savePlatformSetting(key: string, value: string | null, userId: string | null) {
  const def = platformDef(key);
  if (!def) throw new Error(`unknown setting ${key}`);
  if (value === null || value === "") {
    await ownerDb.delete(platformSettings).where(eq(platformSettings.key, key));
  } else {
    const secret = def.kind === "secret" ? encryptSecret(value) : null;
    const plain = def.kind === "secret" ? null : { v: value };
    await ownerDb
      .insert(platformSettings)
      .values({ key, value: plain, secret, updatedBy: userId })
      .onConflictDoUpdate({ target: platformSettings.key, set: { value: plain, secret, updatedAt: new Date(), updatedBy: userId } });
  }
  await load();
}

// ---------------------------------------------------------------- per org

const orgCache = new Map<string, { at: number; rows: Map<string, Row> }>();

async function orgRows(orgId: string): Promise<Map<string, Row>> {
  const hit = orgCache.get(orgId);
  if (hit && Date.now() - hit.at < 30_000) return hit.rows;
  // ownerDb: also read outside a tenant-bound request (login page, sign-in hooks); the caller
  // passes the org it already resolved.
  const r = await ownerDb
    .select({ key: orgSettings.key, value: orgSettings.value, secret: orgSettings.secret })
    .from(orgSettings)
    .where(eq(orgSettings.organizationId, orgId));
  const m = new Map(r.map((x) => [x.key, x]));
  orgCache.set(orgId, { at: Date.now(), rows: m });
  return m;
}

export const invalidateOrgSettings = (orgId?: string) => (orgId ? orgCache.delete(orgId) : orgCache.clear());

// The org's own value, else the platform fallback (see catalog).
export async function orgSetting(orgId: string, key: string): Promise<string | undefined> {
  const own = rowValue((await orgRows(orgId)).get(key));
  if (own !== undefined) return own;
  const fb = orgDef(key)?.fallback;
  return fb ? setting(fb) : undefined;
}

export async function orgSettingIsOwn(orgId: string, key: string): Promise<boolean> {
  return rowValue((await orgRows(orgId)).get(key)) !== undefined;
}

// A JSON-valued org setting (not in the form catalog: sign-in policy etc.).
export async function orgJson<T>(orgId: string, key: string): Promise<T | undefined> {
  const row = (await orgRows(orgId)).get(key);
  return (row?.value ?? undefined) as T | undefined;
}

export async function saveOrgSetting(orgId: string, key: string, value: unknown, userId: string | null, secret = false) {
  if (value === null || value === "" || value === undefined) {
    await ownerDb.delete(orgSettings).where(and(eq(orgSettings.organizationId, orgId), eq(orgSettings.key, key)));
  } else {
    const enc = secret ? encryptSecret(String(value)) : null;
    // Strings are wrapped (see rowValue); objects (JSON settings) are stored as they are.
    const plain = secret ? null : typeof value === "object" ? value : { v: value };
    await ownerDb
      .insert(orgSettings)
      .values({ organizationId: orgId, key, value: plain, secret: enc, updatedBy: userId })
      .onConflictDoUpdate({
        target: [orgSettings.organizationId, orgSettings.key],
        set: { value: plain, secret: enc, updatedAt: new Date(), updatedBy: userId },
      });
  }
  invalidateOrgSettings(orgId);
}

// ---------------------------------------------------------------- boot

await load();

// Better Auth's signing secret: the old variable or a stored one; on a fresh install, generate it
// once and keep it (encrypted) so every replica and restart signs with the same key. Without
// SECRETS_KEY nothing can be stored: Better Auth then uses its development default (as before).
if (!setting("auth.secret") && process.env.SECRETS_KEY) {
  try {
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    const generated = Buffer.from(bytes).toString("base64");
    await ownerDb
      .insert(platformSettings)
      .values({ key: "auth.secret", value: null, secret: encryptSecret(generated) })
      .onConflictDoNothing();
    await load();
  } catch (err) {
    console.error(`[settings] could not store a generated auth secret: ${(err as Error).message}`);
  }
}

export const ALL_PLATFORM_KEYS = PLATFORM_SETTINGS.map((d) => d.key);
