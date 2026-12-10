// Server-side enforcement of the app-access rule (src/access/apps.ts; apps/docs/src/content/docs/engineering/
// ARCHITECTURE.md §3) for the API's data routes -- the web's requireApp is only UX; this is the
// actual gate. Every data route resolves exactly one of:
//
//   service -- a valid service token (src/registryAuth.ts): internal callers, platform-wide.
//   user    -- a Better Auth session whose org (the URL's :org when the route has one, otherwise
//              the session's activeOrganizationId -- Better Auth's own "current org") has one of
//              the route's apps installed and usable by this user.
//
// `legacyData` routes serve data that predates multi-tenancy and belongs to exactly one org (IMT):
// the static campus asset list (@zc8/assets), the CIPA database, the InfluxDB "imt"
// target behind energy/water/restaurant/reports/maps. Holding the right app isn't enough there --
// the org itself must be LEGACY_DATA_ORG, or a second tenant with "maps" would see IMT's campus.
import { APP_CATALOG, type AppSlug, type MeContext } from "@zc8/types";
import { auth } from "../lib/auth";
import { verifyServiceToken } from "../registryAuth";
import { getMeContext } from "./apps";
import { bindTenant } from "../db/client";

export type Access =
  | { kind: "service" }
  | { kind: "user"; userId: string; orgId: string; orgSlug: string; role: string };

export type Denied = { status: number; error: string };

type Options = {
  // Route param holding the org slug (timeseries' :org); absent = use the active org.
  orgParam?: string;
  legacyData?: boolean;
};

// The org that owns all pre-tenancy data (see header). Unset = legacy routes deny every user.
export const legacyDataOrg = () => process.env.LEGACY_DATA_ORG;

// Short per-user cache: getMeContext is ~4 queries and every data request needs it. 30s matches
// "a revoked membership stops working within a minute", same order as the NATS profile cache.
const CTX_TTL_MS = 30_000;
const ctxCache = new Map<string, { at: number; ctx: MeContext | null }>();

// Drop every cached context (something that widens/narrows who sees an app changed, e.g. a WebLab
// rig opened to the whole org). Per-replica; other replicas catch up within CTX_TTL_MS.
export const invalidateContext = () => ctxCache.clear();

async function cachedContext(userId: string) {
  const hit = ctxCache.get(userId);
  if (hit && Date.now() - hit.at < CTX_TTL_MS) return hit.ctx;
  const ctx = await getMeContext(userId);
  ctxCache.set(userId, { at: Date.now(), ctx });
  return ctx;
}

export async function resolveAccess(
  request: Request,
  apps: AppSlug[],
  opts: Options = {},
  params: Record<string, string | undefined> = {},
): Promise<Access | Denied> {
  if (verifyServiceToken(request.headers.get("authorization"))) return { kind: "service" };

  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) return { status: 401, error: "sign in required" };

  const ctx = await cachedContext(session.user.id);
  const wantedSlug = opts.orgParam ? params[opts.orgParam]?.toLowerCase() : undefined;
  const org = wantedSlug
    ? ctx?.orgs.find((o) => o.slug === wantedSlug)
    : session.session.activeOrganizationId
      ? ctx?.orgs.find((o) => o.id === session.session.activeOrganizationId)
      : // No active org set yet (e.g. a fresh API-client session): unambiguous only with one org.
        ctx?.orgs.length === 1
        ? ctx.orgs[0]
        : undefined;
  // Same 404 whether the org doesn't exist, the user isn't in it, or the app is missing -- don't
  // reveal which tenants/apps exist (matches apps/web's requireApp).
  if (!org) return { status: 404, error: "not found" };

  const allowed = apps.some((app) =>
    APP_CATALOG[app].scope === "org" ? org.apps.includes(app) : org.teams.some((t) => t.apps.includes(app)),
  );
  if (!allowed) return { status: 404, error: "not found" };
  if (opts.legacyData && org.slug !== legacyDataOrg()) return { status: 404, error: "not found" };

  // From here on this request reads/writes Postgres as this org only (RLS, DECISIONS.md D7).
  await bindTenant(org.id);
  return { kind: "user", userId: session.user.id, orgId: org.id, orgSlug: org.slug, role: org.role };
}

export const isDenied = (a: Access | Denied): a is Denied => "error" in a;

// Elysia beforeHandle hook: returning a value short-circuits the route with it.
export function appGuard(apps: AppSlug[], opts: Options = {}) {
  return async ({ request, set, params }: { request: Request; set: { status?: number | string }; params?: unknown }) => {
    const access = await resolveAccess(request, apps, opts, (params ?? {}) as Record<string, string>);
    if (isDenied(access)) {
      set.status = access.status;
      return { error: access.error };
    }
  };
}
