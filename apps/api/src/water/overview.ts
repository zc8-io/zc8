// Water Center (DECISIONS.md D24): consumption by asset from hydrometers, tank levels, and the
// hydrometer roster. Units follow the decoders: pulse_count is a cumulative pulse counter (each
// meter's liters-per-pulse turns it into m³), water_level is a tank level in meters.
//
// Settings (projects.org_apps.config of the `water` app):
//   tariffM3, currency, defaultLitersPerPulse
//   meters: { [deviceId]: { litersPerPulse } }
//   tanks:  { [deviceId]: { maxLevelM, capacityM3, lowPct, highPct } }  -- % and volume need maxLevelM
// The caller binds the request to the org (RLS) first. History is read as aggregates, in parts (live,
// closed days) -- see waterLive/waterDays below.
import { and, eq, inArray } from "drizzle-orm";
import type { DeviceScope } from "../access/app-view";
import { db } from "../db/client";
import { assets, devices, sensors } from "../db/schema";
import { orgApps } from "../db/projects/schema";
import { readSensors, readSeries, type Point } from "../data/series";
import { usage } from "../reports/templates/meter-bill";
import { addDays, composeWater, dayRange, signature, type WaterDay, type WaterLive } from "@zc8/types";
import { centerPeriod, clipClosed, forgetShared, intervalAverages, shared } from "../data/aggregates";
import { dailyCounter, rollupRevision } from "../data/rollups";
import { latestValues } from "../energy/overview";
import type { ChartLayout } from "../data/device-charts";

export type TankConfig = { maxLevelM?: number; capacityM3?: number; lowPct?: number; highPct?: number };
export type WaterSettings = {
  tariffM3: number | null;
  currency: string;
  defaultLitersPerPulse: number;
  meters: Record<string, { litersPerPulse?: number }>;
  tanks: Record<string, TankConfig>;
  charts?: ChartLayout; // Charts tab arrangement (src/data/device-charts.ts)
};
export const DEFAULT_WATER: WaterSettings = { tariffM3: null, currency: "BRL", defaultLitersPerPulse: 1, meters: {}, tanks: {} };
const ONLINE_WITHIN = 3 * 3_600_000;

export async function getWaterSettings(orgId: string): Promise<WaterSettings> {
  const [row] = await db.select({ config: orgApps.config }).from(orgApps).where(and(eq(orgApps.organizationId, orgId), eq(orgApps.appSlug, "water")));
  const c = (row?.config ?? {}) as Partial<WaterSettings>;
  return { ...DEFAULT_WATER, ...c, meters: c.meters ?? {}, tanks: c.tanks ?? {} };
}

type Unit = { deviceId: string; sensorId: string; label: string; asset: string | null; sector: string; assets: string[] };

// scope: what the caller's view shows (src/access/app-view.ts, D43); null = every unit.
export async function waterUnits(orgId: string, scope: DeviceScope | null = null) {
  const [sRows, dRows, aRows] = await Promise.all([
    db
      .select({ id: sensors.id, deviceId: sensors.device_id, type: sensors.sensor_type, asset: sensors.asset_id })
      .from(sensors)
      .where(and(eq(sensors.organization_id, orgId), inArray(sensors.sensor_type, ["pulse_count", "water_level"]), eq(sensors.allow, true))),
    db.select().from(devices).where(eq(devices.organization_id, orgId)),
    db.select({ id: assets.id, name: assets.asset_name, parent: assets.parent_asset_id }).from(assets).where(eq(assets.organization_id, orgId)),
  ]);
  const byId = new Map(aRows.map((a) => [a.id, a]));
  const chain = (id: string | null) => {
    const out: (typeof aRows)[number][] = [];
    let a = id ? byId.get(id) : undefined;
    for (let i = 0; a && i < 10; i++) {
      out.push(a);
      a = a.parent ? byId.get(a.parent) : undefined;
    }
    return out;
  };
  const meters: Unit[] = [];
  const tanks: Unit[] = [];
  for (const s of sRows) {
    const d = dRows.find((x) => x.id === s.deviceId);
    if (!d || !d.allow) continue;
    const c = chain(s.asset ?? d.asset_id);
    if (scope && !scope.sees(d, c.map((a) => a.id))) continue;
    const unit: Unit = {
      deviceId: d.id,
      sensorId: s.id,
      label: c[0]?.name ?? `${d.device_model.toUpperCase()} · ${d.serial_number ?? d.dev_eui ?? d.id.slice(0, 8)}`,
      asset: c[0]?.name ?? null,
      sector: c.at(-1)?.name ?? "—",
      assets: c.map((a) => a.id),
    };
    (s.type === "pulse_count" ? meters : tanks).push(unit);
  }
  const byLabel = (a: Unit, b: Unit) => a.label.localeCompare(b.label);
  return { meters: meters.sort(byLabel), tanks: tanks.sort(byLabel) };
}

export async function waterAssets(orgId: string, scope: DeviceScope | null = null) {
  const { meters, tanks } = await waterUnits(orgId, scope);
  const names = new Map((await db.select({ id: assets.id, name: assets.asset_name }).from(assets).where(eq(assets.organization_id, orgId))).map((a) => [a.id, a.name]));
  const count = new Map<string, number>();
  for (const u of [...meters, ...tanks]) for (const a of u.assets) count.set(a, (count.get(a) ?? 0) + 1);
  return [...count].map(([id, n]) => ({ id, name: names.get(id) ?? id, units: n })).sort((a, b) => a.name.localeCompare(b.name));
}

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
// Settings changed: live and days are recomputed (liters per pulse also changes the signature, so
// the browser drops its cached days too).
export const invalidateWaterCache = (orgId: string) => {
  forgetShared(`water-live|${orgId}|`);
  forgetShared(`water-days|${orgId}|`);
};

// The dashboard in parts (@zc8/types centers.ts) -- live (every minute) and closed days
// (immutable: cached here per day and in the browser) -- from InfluxDB aggregates
// (src/data/aggregates.ts), never raw samples except the last hour of each hydrometer (flow).
type Org = { orgId: string; orgSlug: string };
type Filter = { org: Org; assetIds: string[]; scope: DeviceScope | null };
const filterKey = (f: Filter) => `${f.org.orgId}|${[...f.assetIds].sort().join(",")}|${f.scope?.key ?? "*"}`;

async function context(f: Filter) {
  const [settings, all, rev] = await Promise.all([getWaterSettings(f.org.orgId), waterUnits(f.org.orgId, f.scope), shared(`rollup-rev|${f.org.orgId}`, 30_000, () => rollupRevision(f.org.orgId))]);
  const inFilter = (u: Unit) => !f.assetIds.length || u.assets.some((a) => f.assetIds.includes(a));
  const meters = all.meters.filter(inFilter);
  const tanks = all.tanks.filter(inFilter);
  const lpp = (deviceId: string) => settings.meters[deviceId]?.litersPerPulse ?? settings.defaultLitersPerPulse;
  // rev: a stored day was corrected (late data) -- browsers re-read their cached days.
  const sig = signature([...meters.map((m) => `${m.deviceId}:${m.sector}:${lpp(m.deviceId)}`), `rev:${rev}`]);
  return { settings, meters, tanks, lpp, sig };
}
type Ctx = Awaited<ReturnType<typeof context>>;

async function computeDays(f: Filter, c: Ctx, from: string, to: string): Promise<WaterDay[]> {
  const pulses = await dailyCounter(f.org, c.meters.map((m) => m.deviceId), "pulse_count", from, to);
  const sectorOf = new Map(c.meters.map((m) => [m.deviceId, m.sector]));
  return dayRange(from, to).map((day) => {
    const sectors: Record<string, number> = {};
    const meters: Record<string, number> = {};
    let m3 = 0;
    for (const [dev, days] of pulses) {
      const v = ((days.get(day) ?? 0) * c.lpp(dev)) / 1000;
      if (!v) continue;
      m3 += v;
      meters[dev] = v;
      const s = sectorOf.get(dev) ?? "—";
      sectors[s] = (sectors[s] ?? 0) + v;
    }
    return { day, m3, sectors, meters };
  });
}

export async function waterDays(org: Org, assetIds: string[], scope: DeviceScope | null, from: string, to: string) {
  const f = { org, assetIds, scope };
  const c = await context(f);
  const range = clipClosed(from, to, centerPeriod().today);
  if (!range) return { sig: c.sig, days: [] as WaterDay[] };
  const days = await shared(`water-days|${filterKey(f)}|${c.sig}|${range[0]}|${range[1]}`, 6 * 3_600_000, () => computeDays(f, c, range[0], range[1]));
  return { sig: c.sig, days };
}

// The newest reading of each (device, type): the last 6 h in one query, then -- only for devices
// silent that long -- the newest single row of the last week (newest day first, stops at one row).
async function newest(orgSlug: string, ids: string[], type: string, now: Date) {
  const out = new Map<string, Point>();
  if (!ids.length) return out;
  const recent = await latestValues(orgSlug, ids, [type], now);
  for (const id of ids) {
    const v = recent.get(id)?.get(type);
    if (v) out.set(id, { t: v.t, v: v.v });
  }
  await Promise.all(
    ids
      .filter((id) => !out.has(id))
      .map(async (id) => {
        const s = await readSeries(orgSlug, { deviceId: [id], sensorType: [type] }, new Date(now.getTime() - 7 * 86_400_000), now, 1).catch(() => []);
        const p = s.flatMap((x) => x.points).sort((a, b) => b.t - a.t)[0];
        if (p) out.set(id, p);
      }),
  );
  return out;
}

export async function waterLive(org: Org, assetIds: string[] = [], scope: DeviceScope | null = null): Promise<WaterLive> {
  const f = { org, assetIds, scope };
  return shared(`water-live|${filterKey(f)}`, 10_000, async () => {
    const now = new Date();
    const period = centerPeriod(now);
    const c = await context(f);
    const ref = (u: Unit, sensorType: string) => ({ sensorId: u.sensorId, deviceId: u.deviceId, sensorType });
    const [today, lastPulse, lastLevel, lastHour, trend] = await Promise.all([
      computeDays(f, c, period.today, period.today),
      newest(org.orgSlug, c.meters.map((m) => m.deviceId), "pulse_count", now),
      newest(org.orgSlug, c.tanks.map((t) => t.deviceId), "water_level", now),
      readSensors(org.orgSlug, c.meters.map((m) => ref(m, "pulse_count")), new Date(now.getTime() - 3_600_000), now),
      intervalAverages(org.orgSlug, c.tanks.map((t) => t.deviceId), "water_level", now.getTime() - 86_400_000, now.getTime(), 600),
    ]);
    const roster = c.meters.map((m) => {
      const toM3 = c.lpp(m.deviceId) / 1000;
      const last = lastPulse.get(m.deviceId);
      // Flow over the last hour of readings (m³/h), from the counter's increase.
      const recent = (lastHour.get(m.sensorId) ?? []).map((p) => ({ t: p.t, v: p.v * toM3 }));
      const flowM3h = recent.length >= 2 ? usage(recent).total / ((recent.at(-1)!.t - recent[0]!.t) / 3_600_000 || 1) : null;
      return {
        deviceId: m.deviceId,
        label: m.label,
        sector: m.sector,
        litersPerPulse: c.lpp(m.deviceId),
        lastPulses: last?.v ?? null,
        lastReadingAt: last ? new Date(last.t).toISOString() : null,
        online: !!last && now.getTime() - last.t < ONLINE_WITHIN,
        flowM3h,
      };
    });
    const tanks = c.tanks.map((tk) => {
      const cfg = c.settings.tanks[tk.deviceId] ?? {};
      const last = lastLevel.get(tk.deviceId);
      const pct = last && cfg.maxLevelM ? Math.max(0, Math.min(100, (last.v / cfg.maxLevelM) * 100)) : null;
      const low = cfg.lowPct ?? 20;
      const high = cfg.highPct ?? 95;
      const status: WaterLive["tanks"][number]["status"] = pct === null ? (last ? "unconfigured" : "nodata") : pct <= low ? "low" : pct >= high ? "high" : "ok";
      return {
        deviceId: tk.deviceId,
        label: tk.label,
        sector: tk.sector,
        config: { maxLevelM: cfg.maxLevelM ?? null, capacityM3: cfg.capacityM3 ?? null, lowPct: low, highPct: high },
        levelM: last?.v ?? null,
        pct,
        volumeM3: pct !== null && cfg.capacityM3 ? (pct / 100) * cfg.capacityM3 : null,
        status,
        lastReadingAt: last ? new Date(last.t).toISOString() : null,
        online: !!last && now.getTime() - last.t < ONLINE_WITHIN,
        // 24 h trend: 10-minute averages (at most 144 points).
        trend: [...(trend.get(tk.deviceId) ?? new Map<number, number>())].sort((a, b) => a[0] - b[0]).map(([t, v]) => ({ t, v })),
      };
    });
    return { settings: c.settings, updatedAt: now.toISOString(), sig: c.sig, period, meters: roster, tanks, today: today[0]! };
  });
}

// The whole dashboard in one object (GET .../water/overview).
export async function waterOverview(org: Org, assetIds: string[] = [], scope: DeviceScope | null = null) {
  const live = await waterLive(org, assetIds, scope);
  const { days } = await waterDays(org, assetIds, scope, live.period.lastMonthStart, addDays(live.period.today, -1));
  return composeWater(live, days);
}
