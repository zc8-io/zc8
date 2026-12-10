// Energy Center (DECISIONS.md D23): everything the dashboard shows, computed from the org's
// electrical meters' stored readings. Units follow the decoders (packages/go-parse record.go):
// power_* in W / VA / VAr (shown as kW / kVA / kvar), energy_* in kWh, voltage V, current A.
//
//   consumption  -- energy_a_plus increases (counter resets ignored), bucketed by local day
//   demand       -- power_p_total averaged per 15-minute interval (the utility billing window),
//                   summed across meters; the month's demand is the highest such interval
//   sectors      -- month-to-date kWh grouped by the meter's top-level asset
//   quality      -- latest per-phase voltage/current/power/PF and frequency
//   cost         -- kWh x the org's tariff (Energy Center settings)
// History is read as InfluxDB aggregates (src/data/aggregates.ts), in three parts -- live, closed
// days, closed months (@zc8/types centers.ts) -- so the web loads each card on its own and
// keeps closed days in the browser. The caller binds the request to the org (RLS) first.
import { and, desc, eq, inArray } from "drizzle-orm";
import type { DeviceScope } from "../access/app-view";
import type { ChartLayout } from "../data/device-charts";
import { db } from "../db/client";
import { assets, devices, sensors } from "../db/schema";
import { orgApps } from "../db/projects/schema";
import { alertEvents } from "../db/alerts/schema";
import { readSeries, type Point } from "../data/series";
import { addDays, composeEnergy, dayRange, monthOf, signature, type EnergyDay, type EnergyLive, type EnergyMonths } from "@zc8/types";
import { centerPeriod, clipClosed, dayStartMs, forgetShared, intervalAverages, shared } from "../data/aggregates";
import { dailyCounter, dailyQ15, rollupRevision } from "../data/rollups";
import { lastFromNats } from "../live/last";
import { localDayKey, localMidnightUtc, localParts } from "../reports/period";

// layout: the dashboard's widgets in order (web: features/energy), each with its width and an
// optional asset filter -- edited on the dashboard by owners/admins.
// span = width (of 12 columns) on xl screens; spans = its width on lg and 2xl when it differs.
export type EnergyWidget = { id: string; widget: string; span: number; spans?: { lg?: number; "2xl"?: number }; assets?: string[] };
export type EnergySettings = { contractedDemandKw: number | null; tariff: number | null; currency: string; pfTarget: number; layout?: EnergyWidget[]; charts?: ChartLayout };
export const DEFAULT_SETTINGS: EnergySettings = { contractedDemandKw: null, tariff: null, currency: "BRL", pfTarget: 0.92 };

const MIN15 = 15 * 60_000;
const ONLINE_WITHIN = 60 * 60_000;

// Per-phase rows of the quality table: [key, L1, L2, L3, total/avg, unit, divisor].
export const QUALITY_ROWS: [string, string | null, string | null, string | null, string | null, string, number][] = [
  ["voltage_ln", "voltage_u1", "voltage_u2", "voltage_u3", null, "V", 1],
  ["voltage_ll", "voltage_u12", "voltage_u23", "voltage_u31", "voltage_u_ll_avg", "V", 1],
  ["current", "current_i1", "current_i2", "current_i3", "current_i_avg", "A", 1],
  ["neutral", null, null, null, "current_in", "A", 1],
  ["active", "power_p1", "power_p2", "power_p3", "power_p_total", "kW", 1000],
  ["apparent", "power_s1", "power_s2", "power_s3", "power_s_total", "kVA", 1000],
  ["reactive", "power_q1", "power_q2", "power_q3", "power_q_total", "kvar", 1000],
  ["pf", "power_factor1", "power_factor2", "power_factor3", "power_factor", "", 1],
  ["frequency", null, null, null, "frequency", "Hz", 1],
];
const QUALITY_TYPES = [...new Set(QUALITY_ROWS.flatMap((r) => r.slice(1, 5)).filter((x): x is string => !!x))];

export async function getSettings(orgId: string): Promise<EnergySettings> {
  const [row] = await db.select({ config: orgApps.config }).from(orgApps).where(and(eq(orgApps.organizationId, orgId), eq(orgApps.appSlug, "energy")));
  return { ...DEFAULT_SETTINGS, ...((row?.config ?? {}) as Partial<EnergySettings>) };
}

// `assets`: the meter's asset and every ancestor -- what an asset filter matches against.
type Meter = { deviceId: string; label: string; asset: string | null; sector: string; assets: string[]; energy: string | null; power: string | null };

// Meters = the org's devices with an active-energy counter or a total active power reading.
// scope: what the caller's view shows (src/access/app-view.ts, D43); null = every meter.
export async function listMeters(orgId: string, scope: DeviceScope | null = null): Promise<Meter[]> {
  const [sRows, dRows, aRows] = await Promise.all([
    db
      .select({ id: sensors.id, deviceId: sensors.device_id, type: sensors.sensor_type, asset: sensors.asset_id })
      .from(sensors)
      .where(and(eq(sensors.organization_id, orgId), inArray(sensors.sensor_type, ["energy_a_plus", "power_p_total"]), eq(sensors.allow, true))),
    db.select().from(devices).where(eq(devices.organization_id, orgId)),
    db.select({ id: assets.id, name: assets.asset_name, parent: assets.parent_asset_id }).from(assets).where(eq(assets.organization_id, orgId)),
  ]);
  const assetById = new Map(aRows.map((a) => [a.id, a]));
  const chain = (id: string | null) => {
    const out: (typeof aRows)[number][] = [];
    let a = id ? assetById.get(id) : undefined;
    for (let i = 0; a && i < 10; i++) {
      out.push(a);
      a = a.parent ? assetById.get(a.parent) : undefined;
    }
    return out;
  };
  const byDevice = new Map<string, Meter>();
  for (const s of sRows) {
    const d = dRows.find((x) => x.id === s.deviceId);
    if (!d || !d.allow) continue;
    if (scope && !scope.sees(d, chain(s.asset ?? d.asset_id).map((a) => a.id))) continue;
    let m = byDevice.get(d.id);
    if (!m) {
      const assetId = s.asset ?? d.asset_id;
      const own = assetId ? assetById.get(assetId) : undefined;
      m = {
        deviceId: d.id,
        label: own?.name ?? `${d.device_model.toUpperCase()} · ${d.serial_number ?? d.dev_eui ?? d.mac_address ?? d.id.slice(0, 8)}`,
        asset: own?.name ?? null,
        sector: chain(assetId).at(-1)?.name ?? own?.name ?? "—",
        assets: chain(assetId).map((a) => a.id),
        energy: null,
        power: null,
      };
      byDevice.set(d.id, m);
    }
    if (s.type === "energy_a_plus") m.energy = s.id;
    else m.power = s.id;
  }
  return [...byDevice.values()].sort((a, b) => a.label.localeCompare(b.label));
}

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

// Average power per 15-minute interval, per meter, in kW.
export function intervals(points: Point[]): Map<number, number> {
  const acc = new Map<number, { s: number; n: number }>();
  for (const p of points) {
    const k = Math.floor(p.t / MIN15) * MIN15;
    const a = acc.get(k) ?? { s: 0, n: 0 };
    a.s += p.v;
    a.n++;
    acc.set(k, a);
  }
  return new Map([...acc].map(([k, a]) => [k, a.s / a.n / 1000]));
}

// Latest value of each (device, sensor_type) in the last few hours. NATS first -- the API's memory
// mirror of KV LAST (src/live/last.ts), no query at all -- then ONE batched InfluxDB query for the
// devices NATS doesn't have (legacy MQTT path, D5) or has only stale values for.
const LATEST_WINDOW = 6 * 3_600_000;
export async function latestValues(orgSlug: string, deviceIds: string[], types: string[], now: Date) {
  const { found, missing } = await lastFromNats(orgSlug, deviceIds, types, now, LATEST_WINDOW);
  if (!missing.length) return found;
  const fromInflux = await latestFromInflux(orgSlug, missing, types, now);
  for (const [d, m] of fromInflux) found.set(d, m);
  return found;
}

async function latestFromInflux(orgSlug: string, deviceIds: string[], types: string[], now: Date) {
  const out = new Map<string, Map<string, { v: number; t: number }>>();
  if (!deviceIds.length) return out;
  const series = await readSeries(orgSlug, { deviceId: deviceIds, sensorType: types }, new Date(now.getTime() - LATEST_WINDOW), now, 50_000).catch(() => []);
  const norm = (id?: string) => (id ?? "").replaceAll("-", "").toLowerCase();
  const idByToken = new Map(deviceIds.map((d) => [norm(d), d]));
  for (const s of series) {
    const dev = idByToken.get(norm(s.deviceId));
    const last = s.points.at(-1);
    if (!dev || !last) continue;
    const m = out.get(dev) ?? new Map();
    const prev = m.get(s.sensorType);
    if (!prev || prev.t < last.t) m.set(s.sensorType, { v: last.v, t: last.t });
    out.set(dev, m);
  }
  return out;
}

export function qualityTable(latest: Map<string, Map<string, { v: number; t: number }>>, deviceIds: string[]) {
  const avg = (type: string | null, div: number) => {
    if (!type) return null;
    const vs = deviceIds.map((d) => latest.get(d)?.get(type)?.v).filter((v): v is number => v !== undefined);
    if (!vs.length) return null;
    // Power factors can be signed (capacitive/inductive); the table shows magnitude.
    const xs = type.startsWith("power_factor") ? vs.map(Math.abs) : vs;
    // Powers add up across meters; voltages, currents, PF and frequency are averaged.
    return (type.startsWith("power_") && !type.startsWith("power_factor") ? sum(xs) : sum(xs) / xs.length) / div;
  };
  return QUALITY_ROWS.map(([key, l1, l2, l3, total, unit, div]) => ({ key, unit, l1: avg(l1, div), l2: avg(l2, div), l3: avg(l3, div), total: avg(total, div) })).filter(
    (r) => r.l1 !== null || r.l2 !== null || r.l3 !== null || r.total !== null,
  );
}

// Assets that have meters under them (themselves or a descendant), for the dashboard's asset picker.
export async function meterAssets(orgId: string, scope: DeviceScope | null = null) {
  const meters = await listMeters(orgId, scope);
  const names = new Map((await db.select({ id: assets.id, name: assets.asset_name }).from(assets).where(eq(assets.organization_id, orgId))).map((a) => [a.id, a.name]));
  const count = new Map<string, number>();
  for (const m of meters) for (const a of m.assets) count.set(a, (count.get(a) ?? 0) + 1);
  return [...count].map(([id, meters]) => ({ id, name: names.get(id) ?? id, meters })).sort((a, b) => a.name.localeCompare(b.name));
}

// The dashboard in parts (@zc8/types centers.ts): live (cheap, every minute), closed days
// (immutable -- cached per day here and in the browser) and closed months. Every part is computed
// from aggregates (src/data/aggregates.ts), never raw samples.
type Org = { orgId: string; orgSlug: string };
type Filter = { org: Org; assetIds: string[]; scope: DeviceScope | null };
const filterKey = (f: Filter) => `${f.org.orgId}|${[...f.assetIds].sort().join(",")}|${f.scope?.key ?? "*"}`;

async function context(f: Filter) {
  const [all, rev] = await Promise.all([listMeters(f.org.orgId, f.scope), shared(`rollup-rev|${f.org.orgId}`, 30_000, () => rollupRevision(f.org.orgId))]);
  const meters = all.filter((m) => !f.assetIds.length || m.assets.some((a) => f.assetIds.includes(a)));
  // rev: a stored day was corrected (late data) -- browsers re-read their cached days.
  const sig = signature([...meters.map((m) => `${m.deviceId}:${m.sector}:${m.energy ? 1 : 0}${m.power ? 1 : 0}`), `rev:${rev}`]);
  return { meters, sig };
}

// One row per local day in from..to: kWh (counter increases), the day's highest 15-minute demand
// (power averaged per interval, summed across meters) and kWh per sector. Per-meter values come
// from the daily rollups (src/data/rollups.ts: Postgres for closed days, InfluxDB for today);
// withDemand = false skips the 15-minute profiles (monthly totals need only kWh).
async function computeDays(f: Filter, meters: Meter[], from: string, to: string, withDemand = true): Promise<EnergyDay[]> {
  const energyIds = meters.filter((m) => m.energy).map((m) => m.deviceId);
  const powerIds = withDemand ? meters.filter((m) => m.power).map((m) => m.deviceId) : [];
  const [kwh, power] = await Promise.all([dailyCounter(f.org, energyIds, "energy_a_plus", from, to), dailyQ15(f.org, powerIds, "power_p_total", from, to)]);
  const demand = new Map<number, number>();
  for (const series of power.values()) for (const [t, w] of series) demand.set(t, (demand.get(t) ?? 0) + w / 1000);
  const maxByDay = new Map<string, number>();
  for (const [t, kw] of demand) {
    const d = localDayKey(t);
    maxByDay.set(d, Math.max(maxByDay.get(d) ?? 0, kw));
  }
  const sectorOf = new Map(meters.map((m) => [m.deviceId, m.sector]));
  return dayRange(from, to).map((day) => {
    const sectors: Record<string, number> = {};
    let total = 0;
    for (const [dev, days] of kwh) {
      const v = days.get(day) ?? 0;
      if (!v) continue;
      total += v;
      const s = sectorOf.get(dev) ?? "—";
      sectors[s] = (sectors[s] ?? 0) + v;
    }
    return { day, kwh: total, maxKw: maxByDay.get(day) ?? null, sectors };
  });
}

export async function energyDays(org: Org, assetIds: string[], scope: DeviceScope | null, from: string, to: string) {
  const f = { org, assetIds, scope };
  const period = centerPeriod();
  const range = clipClosed(from, to, period.today);
  const { meters, sig } = await context(f);
  if (!range) return { sig, days: [] as EnergyDay[] };
  // Closed days never change: memoized for 6 h (the per-day InfluxDB results are cached as well).
  const days = await shared(`energy-days|${filterKey(f)}|${sig}|${range[0]}|${range[1]}`, 6 * 3_600_000, () => computeDays(f, meters, range[0], range[1]));
  return { sig, days };
}

export async function energyLive(org: Org, assetIds: string[] = [], scope: DeviceScope | null = null): Promise<EnergyLive> {
  const f = { org, assetIds, scope };
  return shared(`energy-live|${filterKey(f)}`, 10_000, async () => {
    const now = new Date();
    const period = centerPeriod(now);
    const [settings, { meters, sig }] = await Promise.all([getSettings(org.orgId), context(f)]);
    const powerIds = meters.filter((m) => m.power).map((m) => m.deviceId);
    const [today, intervalsToday, latest, events] = await Promise.all([
      computeDays(f, meters, period.today, period.today),
      intervalAverages(org.orgSlug, powerIds, "power_p_total", dayStartMs(period.today), now.getTime(), 900),
      latestValues(org.orgSlug, meters.map((m) => m.deviceId), QUALITY_TYPES, now),
      db
        .select({ id: alertEvents.id, severity: alertEvents.severity, message: alertEvents.message, startedAt: alertEvents.startedAt, resolvedAt: alertEvents.resolvedAt })
        .from(alertEvents)
        .where(eq(alertEvents.organizationId, org.orgId))
        .orderBy(desc(alertEvents.startedAt))
        .limit(6),
    ]);
    const total = new Map<number, number>();
    for (const series of intervalsToday.values()) for (const [t, w] of series) total.set(t, (total.get(t) ?? 0) + w / 1000);
    const demandToday = [...total].sort((a, b) => a[0] - b[0]).map(([t, kw]) => ({ t, kw }));
    const lastInterval = demandToday.at(-1);

    let lastReadingAt = 0;
    const nowPower: number[] = [];
    const pfs: number[] = [];
    for (const m of meters) {
      const l = latest.get(m.deviceId);
      const p = l?.get("power_p_total");
      if (p && now.getTime() - p.t < ONLINE_WITHIN) nowPower.push(p.v / 1000);
      const pf = l?.get("power_factor");
      if (pf && now.getTime() - pf.t < ONLINE_WITHIN) pfs.push(Math.abs(pf.v));
      for (const v of l?.values() ?? []) lastReadingAt = Math.max(lastReadingAt, v.t);
    }
    return {
      settings,
      updatedAt: now.toISOString(),
      sig,
      period,
      meters: meters.map((m) => ({ deviceId: m.deviceId, label: m.label, sector: m.sector })),
      status: { online: now.getTime() - lastReadingAt < ONLINE_WITHIN, lastReadingAt: lastReadingAt ? new Date(lastReadingAt).toISOString() : null },
      now: {
        powerKw: nowPower.length ? sum(nowPower) : null,
        demandKw: lastInterval && now.getTime() - lastInterval.t < 2 * MIN15 ? lastInterval.kw : null,
        pf: pfs.length ? sum(pfs) / pfs.length : null,
      },
      today: today[0]!,
      demandToday,
      quality: qualityTable(latest, meters.map((m) => m.deviceId)),
      alerts: events.map((e) => ({ ...e, startedAt: e.startedAt.toISOString(), resolvedAt: e.resolvedAt?.toISOString() ?? null })),
    };
  });
}

// The 5 closed months before this one (the cost chart adds the current month from the days).
export async function energyMonths(org: Org, assetIds: string[] = [], scope: DeviceScope | null = null): Promise<EnergyMonths & { sig: string }> {
  const f = { org, assetIds, scope };
  const { meters, sig } = await context(f);
  const { y, m } = localParts(new Date());
  const starts = Array.from({ length: 6 }, (_, i) => localDayKey(localMidnightUtc(y, m - 5 + i, 1).getTime()));
  const months = await Promise.all(
    starts.slice(0, 5).map((first, i) =>
      shared(`energy-month|${filterKey(f)}|${sig}|${first}`, 7 * 24 * 3_600_000, async () => {
        const days = await computeDays(f, meters, first, addDays(starts[i + 1]!, -1), false);
        return { month: monthOf(first), kwh: sum(days.map((d) => d.kwh)) };
      }),
    ),
  );
  return { sig, months };
}

// Total active power over any window, at a resolution that fits `points` (DECISIONS.md D47: the
// demand chart re-asks this for the visible window on every zoom, down to 1-minute buckets). Each
// meter's bucket average is held until its next one (at most HOLD_MS): meters report every few
// minutes, and a bucket missing some of them must not read as a dip in the total.
const SERIES_BUCKETS = [60, 120, 300, 600, 900, 1800, 3600, 7200, 21_600, 86_400];
const HOLD_MS = 30 * 60_000;
export async function energySeries(org: Org, assetIds: string[], scope: DeviceScope | null, from: number, to: number, points = 600) {
  const { meters } = await context({ org, assetIds, scope });
  const ids = meters.filter((m) => m.power).map((m) => m.deviceId);
  const end = Math.min(to, Date.now());
  const bucketSec = SERIES_BUCKETS.find((b) => (end - from) / (b * 1000) <= points) ?? 86_400;
  if (!ids.length || end <= from) return { bucketSec, points: [] as { t: number; kw: number }[] };
  // Read from HOLD_MS earlier so the first buckets already know every meter's level.
  const per = await intervalAverages(org.orgSlug, ids, "power_p_total", from - HOLD_MS, end, bucketSec);
  const times = [...new Set([...per.values()].flatMap((m) => [...m.keys()]))].sort((a, b) => a - b);
  const series = [...per.values()].map((m) => [...m].sort((a, b) => a[0] - b[0]));
  const idx = series.map(() => 0);
  const out: { t: number; kw: number }[] = [];
  for (const t of times) {
    let total = 0;
    let n = 0;
    series.forEach((rows, k) => {
      while (idx[k]! + 1 < rows.length && rows[idx[k]! + 1]![0] <= t) idx[k]!++;
      const row = rows[idx[k]!];
      if (row && row[0] <= t && t - row[0] <= HOLD_MS) {
        total += row[1];
        n++;
      }
    });
    if (n && t >= from) out.push({ t, kw: total / 1000 });
  }
  return { bucketSec, points: out };
}

// The whole dashboard in one object (GET .../energy/overview, lobby displays).
export async function energyOverview(org: Org, assetIds: string[] = [], scope: DeviceScope | null = null) {
  const live = await energyLive(org, assetIds, scope);
  const [{ days }, months] = await Promise.all([
    energyDays(org, assetIds, scope, live.period.lastMonthStart, addDays(live.period.today, -1)),
    energyMonths(org, assetIds, scope),
  ]);
  return composeEnergy(live, days, months);
}

// Settings changed (tariff, layout): the live part is recomputed; days and months don't depend on them.
export const invalidateEnergyCache = (orgId: string) => forgetShared(`energy-live|${orgId}|`);
