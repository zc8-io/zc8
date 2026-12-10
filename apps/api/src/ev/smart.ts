// Smart charging (DECISIONS.md D60): keep the site under a power limit by limiting the running EV
// sessions. Every 30 s (job leader), per org with it on (org_apps ev config.smartCharging):
//   available = siteLimit - (site meter's power_p_total - the managed sessions' own power)   [meter set]
//             = siteLimit                                                                     [no meter]
// shared equally among the active sessions of chargers zc8 may limit (ev.chargers.smart_charging);
// when it can't give each the minimum, the oldest sessions keep the minimum and the rest pause (0 A).
// Each session gets an OCPP 1.6 SetChargingProfile (TxProfile, amps, tied to its transaction, so it
// ends with the session); sent again only when its limit moves by more than ~1 A or every 10 min.
// A meter reading older than 2 minutes counts as no reading: then the sessions are held at the minimum.
import { and, eq, inArray } from "drizzle-orm";
import { bindTenant, ownerDb, requestScope } from "../db/client";
import { organization } from "../db/auth/schema";
import { orgApps } from "../db/projects/schema";
import { chargers, sessions } from "../db/ev/schema";
import { lastFromNats } from "../live/last";
import { registerJob } from "../jobs/leader";
import { chargerCommand } from "./command";

export type SmartSettings = { enabled: boolean; siteLimitKw: number; meterDeviceId: string | null; minKw: number; maxKw: number; phases: 1 | 3; voltage: number };
export const SMART_DEFAULTS: SmartSettings = { enabled: false, siteLimitKw: 22, meterDeviceId: null, minKw: 1.4, maxKw: 22, phases: 3, voltage: 230 };
export const smartSettings = (config: Record<string, unknown> | null | undefined): SmartSettings => ({ ...SMART_DEFAULTS, ...((config?.smartCharging as Partial<SmartSettings>) ?? {}) });

// Pure share-out (tested): watts per session id, oldest first when there isn't enough for everyone.
export function allocate(active: { id: string; startedAt: Date }[], availableW: number, minW: number, maxW: number): Map<string, number> {
  const out = new Map<string, number>();
  const list = [...active].sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime());
  const avail = Math.max(0, availableW);
  const k = minW > 0 ? Math.min(list.length, Math.floor(avail / minW)) : list.length;
  const share = k ? Math.min(maxW, avail / k) : 0;
  list.forEach((s, i) => out.set(s.id, i < k ? share : 0));
  return out;
}

export const wattsToAmps = (w: number, phases: number, voltage: number) => Math.max(0, Math.floor((w / (phases * voltage)) * 10) / 10);

const RESEND_MS = 10 * 60_000;

async function runOrg(orgId: string, orgSlug: string, cfg: SmartSettings) {
  const active = await ownerDb
    .select({ s: sessions, deviceId: chargers.registryDeviceId })
    .from(sessions)
    .innerJoin(chargers, eq(chargers.id, sessions.chargerId))
    .where(and(eq(sessions.organizationId, orgId), eq(sessions.status, "active"), eq(sessions.authorized, true), eq(chargers.smartCharging, true)));
  if (!active.length) return;
  const evPower = active.reduce((a, r) => a + (r.s.lastPowerW ?? 0), 0);
  const limitW = cfg.siteLimitKw * 1000;
  let available = limitW;
  if (cfg.meterDeviceId) {
    const { found } = await requestScope(async () => {
      await bindTenant(orgId);
      return lastFromNats(orgSlug, [cfg.meterDeviceId!], ["power_p_total"], new Date(), 2 * 60_000);
    });
    const site = found.get(cfg.meterDeviceId)?.get("power_p_total")?.v;
    // No fresh reading: be safe, hold everyone at the minimum.
    available = site === undefined ? cfg.minKw * 1000 * active.length : limitW - Math.max(0, site - evPower);
  }
  const shares = allocate(active.map((r) => ({ id: r.s.id, startedAt: r.s.startedAt })), available, cfg.minKw * 1000, cfg.maxKw * 1000);
  for (const { s, deviceId } of active) {
    const w = shares.get(s.id) ?? 0;
    const amps = wattsToAmps(w, cfg.phases, cfg.voltage);
    const prevAmps = s.limitW === null ? null : wattsToAmps(s.limitW, cfg.phases, cfg.voltage);
    const stale = !s.limitSentAt || Date.now() - s.limitSentAt.getTime() > RESEND_MS;
    if (prevAmps !== null && Math.abs(prevAmps - amps) < 1 && !stale) continue;
    const r = await chargerCommand(deviceId, "SetChargingProfile", {
      connectorId: s.connectorId,
      csChargingProfiles: {
        chargingProfileId: 9000 + s.connectorId,
        transactionId: s.transactionId,
        stackLevel: 1,
        chargingProfilePurpose: "TxProfile",
        chargingProfileKind: "Relative",
        chargingSchedule: { chargingRateUnit: "A", numberPhases: cfg.phases, chargingSchedulePeriod: [{ startPeriod: 0, limit: amps }] },
      },
    });
    if (r.ok && r.payload?.status === "Accepted") await ownerDb.update(sessions).set({ limitW: w, limitSentAt: new Date() }).where(eq(sessions.id, s.id));
    else console.warn(`[ev] smart charging: ${orgSlug} transaction ${s.transactionId}: ${r.error ?? r.payload?.status}`);
  }
}

export async function smartTick() {
  // Cross-org scan for orgs with smart charging on (job leader): owner pool, each org by its own rows.
  const rows = await ownerDb.select({ orgId: orgApps.organizationId, config: orgApps.config }).from(orgApps).where(eq(orgApps.appSlug, "ev"));
  const on = rows.map((r) => ({ orgId: r.orgId, cfg: smartSettings(r.config) })).filter((r) => r.cfg.enabled && r.cfg.siteLimitKw > 0);
  if (!on.length) return;
  const orgs = await ownerDb.select({ id: organization.id, slug: organization.slug }).from(organization).where(inArray(organization.id, on.map((r) => r.orgId)));
  for (const r of on) {
    const slug = orgs.find((o) => o.id === r.orgId)?.slug;
    if (!slug) continue;
    try {
      await runOrg(r.orgId, slug, r.cfg);
    } catch (err) {
      console.error(`[ev] smart charging ${slug}:`, (err as Error).message);
    }
  }
}

registerJob({ name: "ev-smart-charging", everyMs: 30_000, run: smartTick });
