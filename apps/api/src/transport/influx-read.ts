// Where the timeseries API reads an org's data (apps/docs/src/content/docs/engineering/decisions.md D2, read side): the
// org's active input.influxdb3 transport service (host/port/database, token decrypted). Cached
// 30s per org; null when the org has none (callers fall back to infra.json during adoption).
import { and, eq, sql } from "drizzle-orm";
import { subjectToken } from "@zc8/types";
import { db } from "../db/client";
import { organization } from "../db/auth/schema";
import { inputInfluxdb3Config, services } from "../db/transport/schema";
import { decryptSecret } from "../lib/secrets";
import type { OrgTarget } from "../config";
import { shadowCompare } from "../influx/homes";

export type ReadTarget = OrgTarget & { database: string | null; orgToken: string };

const TTL_MS = 30_000;
const cache = new Map<string, { at: number; value: ReadTarget | null }>();

export async function readTargetForOrg(orgSlug: string): Promise<ReadTarget | null> {
  const key = orgSlug.toLowerCase();
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value;

  const [row] = await db
    .select({ orgId: organization.id, cfg: inputInfluxdb3Config })
    .from(services)
    .innerJoin(organization, eq(organization.id, services.organization_id))
    .innerJoin(inputInfluxdb3Config, eq(inputInfluxdb3Config.service_id, services.id))
    .where(and(eq(organization.slug, key), eq(services.service_type, "input.influxdb3"), eq(services.is_active, true)))
    .orderBy(sql`${services.created_at} asc`)
    .limit(1);
  let value: ReadTarget | null = null;
  if (row) {
    try {
      value = {
        host: `${row.cfg.use_tls ? "https" : "http"}://${row.cfg.host}:${row.cfg.port}`,
        token: row.cfg.token ? decryptSecret(row.cfg.token) : "",
        database: row.cfg.database,
        orgToken: subjectToken(row.orgId),
      };
    } catch (err) {
      // e.g. SECRETS_KEY missing/rotated on this API instance: fall back to infra.json (the
      // caller does) rather than failing every query; loud, so it gets fixed.
      console.error(`[influx-read] org "${key}": cannot use its input.influxdb3 service: ${err instanceof Error ? err.message : err}`);
    }
  }
  cache.set(key, { at: Date.now(), value });
  return value;
}

// Read routing (D38): the read side follows the write side. A device whose data an active
// output.influxdb3 service with a read token receives (through its integration profiles' sources:
// the device itself, a device group it is in, its team, or its whole org -- most specific wins,
// then the oldest service) is read from that service's InfluxDB/database. Devices with no such
// service use the org's default (readTargetForOrg, then infra.json). Opt-in: nothing changes until
// a service gets a read token. Cached 30 s per device.
type DeviceRoute = { key: string; target: ReadTarget } | null;
const routeCache = new Map<string, { at: number; value: DeviceRoute }>();
const UUID_HEX = /^[0-9a-f]{32}$/i;
const dashed = (id: string) => (UUID_HEX.test(id) ? `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`.toLowerCase() : id.toLowerCase());

export async function routeDevices(ids: string[]): Promise<Map<string, DeviceRoute>> {
  const out = new Map<string, DeviceRoute>();
  const want = [...new Set(ids.map(dashed))].filter((id) => /^[0-9a-f-]{36}$/.test(id));
  const missing: string[] = [];
  for (const id of want) {
    const hit = routeCache.get(id);
    if (hit && Date.now() - hit.at < TTL_MS) out.set(id, hit.value);
    else missing.push(id);
  }
  if (missing.length) {
    const rows = (await db.execute(sql`
      select distinct on (d.id) d.id as device_id, d.organization_id as org_id, s.id as service_id,
             c.host, c.port, c.use_tls, c.database, c.read_token
      from public.devices d
      join transport.integration_profile_sources src on src.source_organization_id = d.organization_id and (
             src.kind = 'organization'
          or (src.kind = 'team' and src.team_id = d.team_id)
          or (src.kind = 'device' and src.device_id = d.id)
          or (src.kind = 'device_group' and exists (select 1 from public.device_group_devices m where m.device_group_id = src.device_group_id and m.device_id = d.id)))
      join transport.integration_profile_services ps on ps.profile_id = src.profile_id
      join transport.services s on s.id = ps.service_id and s.service_type = 'output.influxdb3' and s.is_active and s.organization_id = d.organization_id
      join transport.service_output_influxdb3_config c on c.service_id = s.id and c.read_token is not null
      where d.id = any(${sql.raw(`array[${missing.map((m) => `'${m}'`).join(",")}]::uuid[]`)})
      order by d.id, case src.kind when 'device' then 0 when 'device_group' then 1 when 'team' then 2 else 3 end, s.created_at`)) as unknown as {
      device_id: string;
      org_id: string;
      service_id: string;
      host: string;
      port: number;
      use_tls: boolean;
      database: string;
      read_token: string;
    }[];
    const byId = new Map(rows.map((r) => [r.device_id, r]));
    for (const id of missing) {
      const r = byId.get(id);
      let value: DeviceRoute = null;
      if (r) {
        try {
          value = {
            key: r.service_id,
            target: { host: `${r.use_tls ? "https" : "http"}://${r.host}:${r.port}`, token: decryptSecret(r.read_token), database: r.database, orgToken: subjectToken(r.org_id) },
          };
        } catch (err) {
          console.error(`[influx-read] service ${r.service_id}: cannot use its read token: ${err instanceof Error ? err.message : err}`);
        }
      }
      routeCache.set(id, { at: Date.now(), value });
      out.set(id, value);
    }
    // D79 step 4 (shadow): compare with the storage routes; logs/counts only, never changes this read.
    shadowCompare(new Map(missing.map((id) => [id, out.get(id) ?? null])));
  }
  return out;
}

export async function orgTokenForSlug(orgSlug: string): Promise<string | null> {
  const [o] = await db.select({ id: organization.id }).from(organization).where(eq(organization.slug, orgSlug.toLowerCase()));
  return o ? subjectToken(o.id) : null;
}
