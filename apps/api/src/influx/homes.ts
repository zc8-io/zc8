// D79 step 4: storage routes -> the home of an org's / team's data of one class over a time range
// (apps/docs/src/content/docs/engineering/influxdb.md 3.3-3.5). A team's own routes win from their
// valid_from; before that (or without any) the org's apply. A range spanning a move comes back as
// several segments, each read from its own home.
//
// SHADOW MODE (step 4): nothing reads through this yet. influx-read.ts's routeDevices compares, per
// device, where it reads today with where the routes say, and logs/counts disagreements
// (zc8_storage_shadow_total). Step 5 switches the readers once the disagreements are understood.
import { eq, sql } from "drizzle-orm";
import { ownerDb } from "../db/client";
import { inputInfluxdb3Config, outputInfluxdb3Config, storageRoutes, type StorageRoute } from "../db/transport/schema";
import { decryptSecret } from "../lib/secrets";
import { config } from "../config";
import { counter } from "../lib/metrics";
import { readTargetForOrg, type ReadTarget } from "../transport/influx-read";

export type Segment = { serviceId: string | null; from: Date; to: Date };

const TTL_MS = 30_000;
const routeCache = new Map<string, { at: number; rows: StorageRoute[] }>();
export const invalidateRoutes = (orgId?: string) => (orgId ? routeCache.delete(orgId) : routeCache.clear());

export async function orgRoutes(orgId: string): Promise<StorageRoute[]> {
  const hit = routeCache.get(orgId);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.rows;
  const rows = await ownerDb.select().from(storageRoutes).where(eq(storageRoutes.organization_id, orgId)).orderBy(storageRoutes.valid_from);
  routeCache.set(orgId, { at: Date.now(), rows });
  return rows;
}

// The effective route at instant t: the team's latest route with valid_from <= t, else the org's.
function effectiveAt(rows: StorageRoute[], teamId: string | null, cls: string, t: number): StorageRoute | null {
  let team: StorageRoute | null = null;
  let org: StorageRoute | null = null;
  for (const r of rows) {
    if (r.data_class !== cls || r.valid_from.getTime() > t) continue;
    if (teamId && r.team_id === teamId) team = r;
    else if (r.team_id === null) org = r;
  }
  return team ?? org;
}

// Pure (exported for tests): the segments of [from, to] by home. undefined serviceId = no route at all.
export function segmentsOf(rows: StorageRoute[], teamId: string | null, cls: string, from: Date, to: Date): (Omit<Segment, "serviceId"> & { serviceId: string | null | undefined })[] {
  const cuts = [...new Set(rows.filter((r) => r.data_class === cls && (r.team_id === null || r.team_id === teamId)).map((r) => r.valid_from.getTime()))]
    .filter((t) => t > from.getTime() && t < to.getTime())
    .sort((a, b) => a - b);
  const bounds = [from.getTime(), ...cuts, to.getTime()];
  const out: (Omit<Segment, "serviceId"> & { serviceId: string | null | undefined })[] = [];
  for (let k = 0; k < bounds.length - 1; k++) {
    const r = effectiveAt(rows, teamId, cls, bounds[k]!);
    const serviceId = r ? r.service_id : undefined;
    const last = out[out.length - 1];
    if (last && last.serviceId === serviceId) last.to = new Date(bounds[k + 1]!);
    else out.push({ serviceId, from: new Date(bounds[k]!), to: new Date(bounds[k + 1]!) });
  }
  return out;
}

export async function homeOf(orgId: string, teamId: string | null, cls: string, from: Date, to: Date) {
  return segmentsOf(await orgRoutes(orgId), teamId, cls, from, to);
}

// Where a home is: a service's own InfluxDB, or the install default (the existing chain: the org's
// input.influxdb3 service, then infra.json / INFLUXDB_HOST).
export async function targetOf(serviceId: string | null, orgSlug: string): Promise<ReadTarget | null> {
  if (serviceId === null) {
    const own = await readTargetForOrg(orgSlug);
    if (own) return own;
    const legacy = config.influxdb.orgs[orgSlug];
    return legacy ? { ...legacy, database: null, orgToken: "" } : null;
  }
  for (const [cfg, tokenCol] of [
    [outputInfluxdb3Config, "read_token"],
    [inputInfluxdb3Config, "token"],
  ] as const) {
    const [r] = await ownerDb.select().from(cfg).where(eq(cfg.service_id, serviceId));
    if (!r) continue;
    const enc = (tokenCol === "read_token" ? ((r as { read_token?: string | null }).read_token ?? r.token) : r.token) as string | null;
    return { host: `${r.use_tls ? "https" : "http"}://${r.host}:${r.port}`, token: enc ? decryptSecret(enc) : "", database: r.database, orgToken: "" };
  }
  return null;
}

// "host:port/database" -- what the shadow comparison compares (the same physical place counts as equal,
// whichever path names it). database null = the reader's own default database.
export const placeOf = (t: ReadTarget | null) => (t ? `${t.host.replace(/^https?:\/\//, "")}/${t.database ?? "(default)"}` : "(none)");

const shadow = counter("zc8_storage_shadow_total", "Storage routes (D79) compared with today's read path, by outcome (match, mismatch, unrouted).");
const logged = new Map<string, number>();

// Compare, for these devices, today's read target (by device id; null = the org default) with the home
// the routes give for "now". Never throws, never blocks the read; logs each disagreement once an hour.
export function shadowCompare(current: Map<string, { target: ReadTarget } | null>) {
  void (async () => {
    const ids = [...current.keys()];
    if (!ids.length) return;
    const rows = (await ownerDb.execute(sql`
      select d.id, d.organization_id org_id, o.slug, d.team_id, coalesce(d.data_class, m.data_class, 'iot') cls
      from public.devices d join auth.organization o on o.id = d.organization_id
      left join public.device_models m on m.code = d.device_model
      where d.id = any(${sql.raw(`array[${ids.map((i) => `'${i}'`).join(",")}]::uuid[]`)})`)) as unknown as { id: string; org_id: string; slug: string; team_id: string | null; cls: string }[];
    const now = new Date();
    for (const d of rows) {
      const [seg] = await homeOf(d.org_id, d.team_id, d.cls, now, new Date(now.getTime() + 1));
      if (!seg || seg.serviceId === undefined) {
        shadow.inc({ outcome: "unrouted" });
        continue;
      }
      const cur = current.get(d.id);
      const today = placeOf(cur ? cur.target : await targetOf(null, d.slug));
      const routed = placeOf(await targetOf(seg.serviceId, d.slug));
      if (today === routed) {
        shadow.inc({ outcome: "match" });
        continue;
      }
      shadow.inc({ outcome: "mismatch" });
      const key = `${d.id}|${today}|${routed}`;
      if (Date.now() - (logged.get(key) ?? 0) > 3_600_000) {
        logged.set(key, Date.now());
        console.warn(`[storage-shadow] device ${d.id} (${d.slug}, class ${d.cls}): read today from ${today}, routes say ${routed}`);
      }
    }
  })().catch((err) => console.error(`[storage-shadow] ${err instanceof Error ? err.message : err}`));
}

