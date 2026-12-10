// Race analysis API (DECISIONS.md D26) -- needs the `race` app (an org app since D43). Vehicles
// restricted to a team (devices.visibility "team") are hidden from everyone but that team and org
// owners/admins; vehicles the registry doesn't know stay visible. Reads decoded CAN telemetry (written by the deleted ZC2X pipeline; no NATS-path writer yet): database
// RACE_INFLUX_DATABASE (default "zc2x"), table "telemetry", one row per signal sample with tags
// device_id/sensor_type/can_message_name and one of value_float/value_int/value_bool. Read through
// the org's InfluxDB read target (its input.influxdb3 service, else infra.json).
//   GET /api/orgs/:org/race/sessions?days=30          logging sessions (contiguous data, 15-min gaps split)
//   GET /api/orgs/:org/race/channels?device&from&to   channels in a time range, with sample counts
//   GET /api/orgs/:org/race/data?device&from&to&channels=a,b   samples, columnar per channel (<= 3 h)
import { Elysia, t } from "elysia";
import { and, eq } from "drizzle-orm";
import { subjectToken } from "@zc8/types";
import { isDenied, resolveAccess } from "../access/guard";
import { appView, isDeniedView } from "../access/app-view";
import { db } from "../db/client";
import { devices } from "../db/schema";
import { querySql, type InfluxRow } from "../influxdb";
import { readTargetForOrg } from "../transport/influx-read";
import { config, type OrgTarget } from "../config";

type Set = { status?: number | string };
const DATABASE = () => process.env.RACE_INFLUX_DATABASE ?? "zc2x";
const TABLE = "telemetry";
const MAX_RANGE_MS = 3 * 3_600_000;
const GAP_MS = 15 * 60_000;

async function access(request: Request, set: Set, orgSlug: string) {
  const a = await resolveAccess(request, ["race"], { orgParam: "org" }, { org: orgSlug });
  if (isDenied(a)) {
    set.status = a.status;
    return { error: a.error } as const;
  }
  if (a.kind !== "user") {
    set.status = 400;
    return { error: "race analysis is per user/org" } as const;
  }
  const v = await appView(a, "race");
  if (isDeniedView(v)) {
    set.status = v.status;
    return { error: v.error } as const;
  }
  // Hidden vehicles, both id spellings (uuid / 32-hex NATS token).
  const restricted = await db.select({ id: devices.id, team_id: devices.team_id, visibility: devices.visibility }).from(devices).where(and(eq(devices.organization_id, a.orgId), eq(devices.visibility, "team")));
  const hidden = new Set(restricted.filter((d) => !v.sees(d)).flatMap((d) => [d.id, subjectToken(d.id)]));
  return { orgId: a.orgId, orgSlug: a.orgSlug, hidden };
}

async function target(orgSlug: string): Promise<OrgTarget | null> {
  return (await readTargetForOrg(orgSlug)) ?? config.influxdb.orgs[orgSlug] ?? null;
}

// "database not found" just means this org logs no vehicle telemetry (yet): not an error.
async function run(orgSlug: string, sql: string, params: Record<string, string>): Promise<{ rows: InfluxRow[] } | { unavailable: string }> {
  const tg = await target(orgSlug);
  if (!tg) return { unavailable: "no InfluxDB read target for this organization" };
  try {
    return { rows: await querySql(sql, params, DATABASE(), tg) };
  } catch (err) {
    const msg = (err as Error).message;
    if (/database not found|table .* not found|not found/i.test(msg)) return { unavailable: `no vehicle telemetry logged (database "${DATABASE()}")` };
    throw err;
  }
}

const ns = (ms: number) => (BigInt(Math.round(ms)) * 1_000_000n).toString();
const RANGE = `time >= arrow_cast(CAST($start AS BIGINT), 'Timestamp(Nanosecond, None)') AND time <= arrow_cast(CAST($end AS BIGINT), 'Timestamp(Nanosecond, None)')`;

function range(q: { from: string; to: string }, set: Set): { from: number; to: number } | { error: string } {
  const from = Date.parse(q.from);
  const to = Date.parse(q.to);
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) {
    set.status = 400;
    return { error: "from/to must be ISO date-times with from < to" };
  }
  if (to - from > MAX_RANGE_MS) {
    set.status = 400;
    return { error: "load at most 3 hours at a time (pick a session or a narrower window)" };
  }
  return { from, to };
}

export const raceRoutes = new Elysia()
  .get(
    "/api/orgs/:org/race/sessions",
    async ({ request, set, params, query }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      const days = Math.min(Math.max(Number(query.days ?? 30) || 30, 1), 365);
      const now = Date.now();
      const res = await run(
        ctx.orgSlug,
        `SELECT device_id, CAST(CAST(date_bin(INTERVAL '1 minute', time) AS BIGINT) / 1000000 AS VARCHAR) AS m, count(*) AS n
         FROM "${TABLE}" WHERE ${RANGE} GROUP BY 1, 2 ORDER BY 1, 2`,
        { start: ns(now - days * 86_400_000), end: ns(now) },
      );
      if ("unavailable" in res) return { available: false, reason: res.unavailable, sessions: [] };
      const sessions: { deviceId: string; start: string; end: string; samples: number }[] = [];
      let cur: { deviceId: string; start: number; end: number; samples: number } | null = null;
      for (const r of res.rows) {
        const dev = String(r.device_id);
        if (ctx.hidden.has(dev.toLowerCase())) continue;
        const m = Number(r.m);
        if (cur && cur.deviceId === dev && m - cur.end <= GAP_MS) {
          cur.end = m + 60_000;
          cur.samples += Number(r.n);
        } else {
          if (cur) sessions.push({ deviceId: cur.deviceId, start: new Date(cur.start).toISOString(), end: new Date(cur.end).toISOString(), samples: cur.samples });
          cur = { deviceId: dev, start: m, end: m + 60_000, samples: Number(r.n) };
        }
      }
      if (cur) sessions.push({ deviceId: cur.deviceId, start: new Date(cur.start).toISOString(), end: new Date(cur.end).toISOString(), samples: cur.samples });
      return { available: true, sessions: sessions.reverse() };
    },
    { params: t.Object({ org: t.String() }), query: t.Object({ days: t.Optional(t.String()) }), detail: { summary: "Logged vehicle sessions", tags: ["race"] } },
  )
  .get(
    "/api/orgs/:org/race/channels",
    async ({ request, set, params, query }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      if (ctx.hidden.has(query.device.toLowerCase())) return ((set.status = 404), { error: "unknown vehicle" });
      const r = range(query, set);
      if ("error" in r) return r;
      const res = await run(
        ctx.orgSlug,
        `SELECT sensor_type, can_message_name, count(*) AS n FROM "${TABLE}" WHERE device_id = $device AND ${RANGE} GROUP BY 1, 2 ORDER BY 2, 1`,
        { device: query.device, start: ns(r.from), end: ns(r.to) },
      );
      if ("unavailable" in res) return [];
      return res.rows.map((x) => ({ channel: String(x.sensor_type), message: String(x.can_message_name ?? ""), samples: Number(x.n) }));
    },
    {
      params: t.Object({ org: t.String() }),
      query: t.Object({ device: t.String({ maxLength: 80 }), from: t.String(), to: t.String() }),
      detail: { summary: "Channels logged in a time range", tags: ["race"] },
    },
  )
  .get(
    "/api/orgs/:org/race/data",
    async ({ request, set, params, query }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      if (ctx.hidden.has(query.device.toLowerCase())) return ((set.status = 404), { error: "unknown vehicle" });
      const r = range(query, set);
      if ("error" in r) return r;
      const channels = query.channels.split(",").map((c) => c.trim()).filter((c) => /^[a-z0-9_]{1,64}$/.test(c)).slice(0, 40);
      if (!channels.length) {
        set.status = 400;
        return { error: "pick at least one channel" };
      }
      const params2: Record<string, string> = { device: query.device, start: ns(r.from), end: ns(r.to) };
      channels.forEach((c, i) => (params2[`c${i}`] = c));
      const res = await run(
        ctx.orgSlug,
        `SELECT CAST(CAST(time AS BIGINT) / 1000000 AS VARCHAR) AS t, sensor_type,
                COALESCE(value_float, CAST(value_int AS DOUBLE), CASE WHEN value_bool THEN 1.0 WHEN NOT value_bool THEN 0.0 END) AS v
         FROM "${TABLE}" WHERE device_id = $device AND sensor_type IN (${channels.map((_, i) => `$c${i}`).join(", ")}) AND ${RANGE}
         ORDER BY time LIMIT 3000000`,
        params2,
      );
      if ("unavailable" in res) return { channels: {} };
      const out: Record<string, { t: number[]; v: number[] }> = {};
      for (const row of res.rows) {
        const v = Number(row.v);
        if (!Number.isFinite(v)) continue;
        const c = (out[String(row.sensor_type)] ??= { t: [], v: [] });
        c.t.push(Number(row.t));
        c.v.push(v);
      }
      return { channels: out };
    },
    {
      params: t.Object({ org: t.String() }),
      query: t.Object({ device: t.String({ maxLength: 80 }), from: t.String(), to: t.String(), channels: t.String({ maxLength: 4000 }) }),
      detail: { summary: "Channel samples (columnar)", tags: ["race"] },
    },
  );
