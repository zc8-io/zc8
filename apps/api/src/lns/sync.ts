// Mirror a ChirpStack tenant into the lns.* tables (DECISIONS.md D30, D37): applications, device
// profiles, devices, gateways -- each row stamped with the tenant it came from. Devices whose DevEUI
// (gateways: Gateway ID) is already in the zc8 registry (same org) are linked automatically; links
// made by hand are kept. Rows that disappeared from ChirpStack are removed from the mirror -- only
// the mirror: nothing is ever deleted in ChirpStack -- unless that would remove most of it at once
// (a wrong tenant or API key looks exactly like that), which needs `force`.
// Runs inside the org's tenant scope (RLS): on demand from the API, every 15 min on the job leader
// (gateway state every 2 min).
import { and, eq, inArray, isNull, notInArray, sql } from "drizzle-orm";
import { bindTenant, db, ownerDb, requestScope } from "../db/client";
import { devices } from "../db/schema";
import { lnsApplications, lnsDeviceProfiles, lnsDevices, lnsGateways, lnsServers } from "../db/lns/schema";
import { member, organization } from "../db/auth/schema";
import { notifications } from "../db/alerts/schema";
import { decryptSecret } from "../lib/secrets";
import { registerJob } from "../jobs/leader";
import { ThingPark } from "./thingpark";
import { ChirpStack, ChirpStackError } from "./chirpstack";

export type Server = typeof lnsServers.$inferSelect;
// ChirpStack-only actions (create devices/gateways, gateway metrics, downlinks) on a ThingPark server
// fail with code 12 (UNIMPLEMENTED) until D53 steps 4-5 exist.
export const clientFor = (s: Server) => {
  if (s.provider !== "chirpstackv4") throw new ChirpStackError("this action isn't available for ThingPark connections yet (DECISIONS.md D53)", 12);
  return new ChirpStack(s.apiUrl, decryptSecret(s.apiKeyEnc));
};
export const thingParkFor = (s: Server) => new ThingPark(s.apiUrl, s.clientId ?? "", decryptSecret(s.apiKeyEnc));

export class MirrorGuardError extends Error {}

// Refuse to drop more than half of a mirror of >= 10 rows in one sync without `force`.
function guardRemoval(what: string, existing: number, keep: number, force: boolean) {
  const removing = existing - keep;
  if (!force && existing >= 10 && removing > existing / 2)
    throw new MirrorGuardError(
      `The network server returned ${keep} ${what} but zc8 holds ${existing}: removing ${removing} at once looks like a wrong tenant, account or key. Check the connection, then sync again with "force" if it's right.`,
    );
}

export async function syncServer(s: Server, opts: { force?: boolean } = {}) {
  if (s.provider === "thingpark") return syncThingPark(s, !!opts.force);
  if (!s.tenantId) throw new Error("pick the ChirpStack tenant first");
  const force = !!opts.force;
  const cs = clientFor(s);
  try {
    const [apps, profiles] = await Promise.all([cs.listApplications(s.tenantId), cs.listDeviceProfiles(s.tenantId)]);
    const now = new Date();
    for (const a of apps) {
      await db
        .insert(lnsApplications)
        .values({ organizationId: s.organizationId, serverId: s.id, externalId: a.id, tenantId: s.tenantId, name: a.name, description: a.description || null, syncedAt: now })
        .onConflictDoUpdate({ target: [lnsApplications.serverId, lnsApplications.externalId], set: { tenantId: s.tenantId, name: a.name, description: a.description || null, syncedAt: now } });
    }
    for (const p of profiles) {
      const v = { tenantId: s.tenantId, name: p.name, region: p.region, macVersion: p.macVersion, regParamsRevision: p.regParamsRevision, supportsOtaa: p.supportsOtaa, syncedAt: now };
      await db
        .insert(lnsDeviceProfiles)
        .values({ organizationId: s.organizationId, serverId: s.id, externalId: p.id, ...v })
        .onConflictDoUpdate({ target: [lnsDeviceProfiles.serverId, lnsDeviceProfiles.externalId], set: v });
    }
    const appRows = await db.select().from(lnsApplications).where(eq(lnsApplications.serverId, s.id));
    const profRows = await db.select().from(lnsDeviceProfiles).where(eq(lnsDeviceProfiles.serverId, s.id));
    const appId = new Map(appRows.map((a) => [a.externalId, a.id]));
    const profId = new Map(profRows.map((p) => [p.externalId, p.id]));
    const seen: string[] = [];
    for (const a of apps) {
      for (const d of await cs.listDevices(a.id)) {
        seen.push(d.devEui);
        const v = {
          tenantId: s.tenantId,
          applicationId: appId.get(a.id)!,
          deviceProfileId: profId.get(d.deviceProfileId) ?? null,
          name: d.name,
          description: d.description || null,
          lastSeenAt: d.lastSeenAt,
          syncedAt: now,
        };
        await db
          .insert(lnsDevices)
          .values({ organizationId: s.organizationId, serverId: s.id, devEui: d.devEui, ...v })
          .onConflictDoUpdate({ target: [lnsDevices.serverId, lnsDevices.devEui], set: v });
      }
    }
    // Gone from ChirpStack: drop the mirror rows (guarded).
    const [{ n: held }] = (await db.select({ n: sql<number>`count(*)::int` }).from(lnsDevices).where(eq(lnsDevices.serverId, s.id))) as [{ n: number }];
    guardRemoval("devices", held, new Set(seen).size, force);
    if (seen.length) await db.delete(lnsDevices).where(and(eq(lnsDevices.serverId, s.id), notInArray(lnsDevices.devEui, seen)));
    else await db.delete(lnsDevices).where(eq(lnsDevices.serverId, s.id));
    const appIds = apps.map((a) => a.id);
    if (appIds.length) await db.delete(lnsApplications).where(and(eq(lnsApplications.serverId, s.id), notInArray(lnsApplications.externalId, appIds)));
    const profIds = profiles.map((p) => p.id);
    if (profIds.length) await db.delete(lnsDeviceProfiles).where(and(eq(lnsDeviceProfiles.serverId, s.id), notInArray(lnsDeviceProfiles.externalId, profIds)));
    // Auto-link by DevEUI to the org's registry devices.
    const unlinked = await db.select({ id: lnsDevices.id, devEui: lnsDevices.devEui }).from(lnsDevices).where(and(eq(lnsDevices.serverId, s.id), isNull(lnsDevices.registryDeviceId)));
    if (unlinked.length) {
      const reg = await db
        .select({ id: devices.id, devEui: sql<string>`lower(${devices.dev_eui})` })
        .from(devices)
        .where(and(eq(devices.organization_id, s.organizationId), inArray(sql`lower(${devices.dev_eui})`, unlinked.map((u) => u.devEui))));
      const byEui = new Map(reg.map((r) => [r.devEui, r.id]));
      for (const u of unlinked) {
        const rid = byEui.get(u.devEui);
        if (rid) await db.update(lnsDevices).set({ registryDeviceId: rid }).where(eq(lnsDevices.id, u.id));
      }
    }
    const gateways = await syncGatewaysOf(s, cs, force);
    await db.update(lnsServers).set({ lastSyncAt: now, lastError: null }).where(eq(lnsServers.id, s.id));
    // New applications get their MQTT certificate right away (certificate mode, D53).
    if (s.mqttAuth === "certificates") await (await import("./certs")).ensureCertificates(s);
    return { applications: apps.length, deviceProfiles: profiles.length, devices: seen.length, gateways };
  } catch (err) {
    await db.update(lnsServers).set({ lastError: (err as Error).message }).where(eq(lnsServers.id, s.id));
    throw err;
  }
}

// ThingPark (D53): read-only mirror of the account's devices and base stations into the same tables.
// ThingPark has no "applications": its devices hang off one application row per connection, named
// after it. Base stations are its gateways (ids are LRR ids, so they link to registry gateways only
// when a registry gateway carries that id). Nothing is ever changed in ThingPark.
async function syncThingPark(s: Server, force: boolean) {
  const tp = thingParkFor(s);
  try {
    const now = new Date();
    const list = await tp.listDevices();
    const [app] = await db
      .insert(lnsApplications)
      .values({ organizationId: s.organizationId, serverId: s.id, externalId: "thingpark", name: s.name, syncedAt: now })
      .onConflictDoUpdate({ target: [lnsApplications.serverId, lnsApplications.externalId], set: { name: s.name, syncedAt: now } })
      .returning({ id: lnsApplications.id });
    // Device profiles: only the ones the account's devices use (a shared platform has thousands).
    const used = new Map(list.filter((d) => d.profile).map((d) => [d.profile!, d.profileName ?? d.profile!]));
    for (const [externalId, name] of used) {
      await db
        .insert(lnsDeviceProfiles)
        .values({ organizationId: s.organizationId, serverId: s.id, externalId, name, syncedAt: now })
        .onConflictDoUpdate({ target: [lnsDeviceProfiles.serverId, lnsDeviceProfiles.externalId], set: { name, syncedAt: now } });
    }
    const profId = new Map((await db.select().from(lnsDeviceProfiles).where(eq(lnsDeviceProfiles.serverId, s.id))).map((p) => [p.externalId, p.id]));
    const [{ n: held }] = (await db.select({ n: sql<number>`count(*)::int` }).from(lnsDevices).where(eq(lnsDevices.serverId, s.id))) as [{ n: number }];
    const seen = [...new Set(list.map((d) => d.devEui))];
    guardRemoval("devices", held, seen.length, force);
    for (const d of list) {
      const v = {
        applicationId: app!.id,
        deviceProfileId: d.profile ? (profId.get(d.profile) ?? null) : null,
        name: d.name,
        lastSeenAt: d.lastSeenAt,
        ...(d.rssi !== null ? { lastRssi: Math.round(d.rssi) } : {}),
        ...(d.snr !== null ? { lastSnr: d.snr } : {}),
        ...(d.battery !== null ? { batteryLevel: d.battery } : {}),
        syncedAt: now,
      };
      await db
        .insert(lnsDevices)
        .values({ organizationId: s.organizationId, serverId: s.id, devEui: d.devEui, ...v })
        .onConflictDoUpdate({ target: [lnsDevices.serverId, lnsDevices.devEui], set: v });
    }
    if (seen.length) await db.delete(lnsDevices).where(and(eq(lnsDevices.serverId, s.id), notInArray(lnsDevices.devEui, seen)));
    else await db.delete(lnsDevices).where(eq(lnsDevices.serverId, s.id));
    if (used.size) await db.delete(lnsDeviceProfiles).where(and(eq(lnsDeviceProfiles.serverId, s.id), notInArray(lnsDeviceProfiles.externalId, [...used.keys()])));
    await linkDevices(s);
    // Base stations: optional (a Community account using public coverage has none of its own).
    let gateways = 0;
    let gwError: string | null = null;
    try {
      const bss = await tp.listBaseStations();
      const before = await db.select({ n: sql<number>`count(*)::int` }).from(lnsGateways).where(eq(lnsGateways.serverId, s.id));
      guardRemoval("gateways", before[0]?.n ?? 0, bss.length, force);
      for (const b of bss) {
        const description = [b.model, b.rfRegion, b.lrrId ? `LRR ${b.lrrId}` : null].filter(Boolean).join(" · ") || null;
        const v = { name: b.name, description, lat: b.lat, lng: b.lng, state: b.state, lastSeenAt: b.lastSeenAt, syncedAt: now };
        await db
          .insert(lnsGateways)
          .values({ organizationId: s.organizationId, serverId: s.id, gatewayId: b.gatewayId, ...v })
          .onConflictDoUpdate({ target: [lnsGateways.serverId, lnsGateways.gatewayId], set: v });
      }
      const ids = bss.map((b) => b.gatewayId);
      if (ids.length) await db.delete(lnsGateways).where(and(eq(lnsGateways.serverId, s.id), notInArray(lnsGateways.gatewayId, ids)));
      else await db.delete(lnsGateways).where(eq(lnsGateways.serverId, s.id));
      await linkGateways(s);
      gateways = bss.length;
    } catch (err) {
      if (err instanceof MirrorGuardError) throw err;
      gwError = `base stations: ${(err as Error).message}`;
    }
    await db.update(lnsServers).set({ lastSyncAt: now, lastError: gwError }).where(eq(lnsServers.id, s.id));
    return { applications: 1, deviceProfiles: used.size, devices: seen.length, gateways };
  } catch (err) {
    await db.update(lnsServers).set({ lastError: (err as Error).message }).where(eq(lnsServers.id, s.id));
    throw err;
  }
}

// Link mirrored gateways to the org's registry gateways by gateway EUI (devices.gateway_id).
async function linkGateways(s: Server) {
  const unlinked = await db.select({ id: lnsGateways.id, gatewayId: lnsGateways.gatewayId }).from(lnsGateways).where(and(eq(lnsGateways.serverId, s.id), isNull(lnsGateways.registryDeviceId)));
  if (!unlinked.length) return;
  const reg = await db
    .select({ id: devices.id, gid: sql<string>`lower(${devices.gateway_id})` })
    .from(devices)
    .where(and(eq(devices.organization_id, s.organizationId), inArray(sql`lower(${devices.gateway_id})`, unlinked.map((u) => u.gatewayId))));
  const byId = new Map(reg.map((r) => [r.gid, r.id]));
  for (const u of unlinked) {
    const rid = byId.get(u.gatewayId);
    if (rid) await db.update(lnsGateways).set({ registryDeviceId: rid }).where(eq(lnsGateways.id, u.id));
  }
}

// Link mirrored devices to the org's registry devices by DevEUI.
async function linkDevices(s: Server) {
  const unlinked = await db.select({ id: lnsDevices.id, devEui: lnsDevices.devEui }).from(lnsDevices).where(and(eq(lnsDevices.serverId, s.id), isNull(lnsDevices.registryDeviceId)));
  if (!unlinked.length) return;
  const reg = await db
    .select({ id: devices.id, devEui: sql<string>`lower(${devices.dev_eui})` })
    .from(devices)
    .where(and(eq(devices.organization_id, s.organizationId), inArray(sql`lower(${devices.dev_eui})`, unlinked.map((u) => u.devEui))));
  const byEui = new Map(reg.map((r) => [r.devEui, r.id]));
  for (const u of unlinked) {
    const rid = byEui.get(u.devEui);
    if (rid) await db.update(lnsDevices).set({ registryDeviceId: rid }).where(eq(lnsDevices.id, u.id));
  }
}

// The tenant's gateways: upsert, link to registry gateways by Gateway ID, drop the ones gone (guarded),
// and tell the org's owners/admins when one goes offline / comes back.
async function syncGatewaysOf(s: Server, cs: ChirpStack, force: boolean) {
  const list = (await cs.listGateways(s.tenantId!)).filter((g) => !g.tenantId || g.tenantId === s.tenantId);
  const before = await db.select().from(lnsGateways).where(eq(lnsGateways.serverId, s.id));
  guardRemoval("gateways", before.length, list.length, force);
  const prev = new Map(before.map((g) => [g.gatewayId, g]));
  const now = new Date();
  for (const g of list) {
    const v = { tenantId: s.tenantId, name: g.name, description: g.description || null, lat: g.lat, lng: g.lng, altitude: g.altitude, state: g.state, lastSeenAt: g.lastSeenAt, syncedAt: now };
    await db
      .insert(lnsGateways)
      .values({ organizationId: s.organizationId, serverId: s.id, gatewayId: g.gatewayId, ...v })
      .onConflictDoUpdate({ target: [lnsGateways.serverId, lnsGateways.gatewayId], set: v });
  }
  const ids = list.map((g) => g.gatewayId);
  if (ids.length) await db.delete(lnsGateways).where(and(eq(lnsGateways.serverId, s.id), notInArray(lnsGateways.gatewayId, ids)));
  else await db.delete(lnsGateways).where(eq(lnsGateways.serverId, s.id));

  const unlinked = await db.select({ id: lnsGateways.id, gatewayId: lnsGateways.gatewayId }).from(lnsGateways).where(and(eq(lnsGateways.serverId, s.id), isNull(lnsGateways.registryDeviceId)));
  if (unlinked.length) {
    const reg = await db
      .select({ id: devices.id, gid: sql<string>`lower(${devices.gateway_id})` })
      .from(devices)
      .where(and(eq(devices.organization_id, s.organizationId), inArray(sql`lower(${devices.gateway_id})`, unlinked.map((u) => u.gatewayId))));
    const byId = new Map(reg.map((r) => [r.gid, r.id]));
    for (const u of unlinked) {
      const rid = byId.get(u.gatewayId);
      if (rid) await db.update(lnsGateways).set({ registryDeviceId: rid }).where(eq(lnsGateways.id, u.id));
    }
  }

  // Offline / back online: once per transition, to the org's owners and admins.
  const changes: { g: (typeof list)[number]; offline: boolean }[] = [];
  for (const g of list) {
    const p = prev.get(g.gatewayId);
    if (g.state === "offline" && !p?.offlineNotifiedAt && p?.state === "online") changes.push({ g, offline: true });
    else if (g.state === "online" && p?.offlineNotifiedAt) changes.push({ g, offline: false });
  }
  if (changes.length) {
    // Membership is Better Auth data: owner pool, this org only.
    const admins = await ownerDb.select({ userId: member.userId }).from(member).where(and(eq(member.organizationId, s.organizationId), inArray(member.role, ["owner", "admin"])));
    const [org] = await ownerDb.select({ slug: organization.slug }).from(organization).where(eq(organization.id, s.organizationId));
    for (const { g, offline } of changes) {
      await db.update(lnsGateways).set({ offlineNotifiedAt: offline ? now : null }).where(and(eq(lnsGateways.serverId, s.id), eq(lnsGateways.gatewayId, g.gatewayId)));
      if (!admins.length) continue;
      const when = g.lastSeenAt ? g.lastSeenAt.toISOString().slice(0, 16).replace("T", " ") + " UTC" : "—";
      await db.insert(notifications).values(
        admins.map((a) => ({
          organizationId: s.organizationId,
          userId: a.userId,
          severity: offline ? ("critical" as const) : ("info" as const),
          title: offline ? `Gateway offline: ${g.name}` : `Gateway back online: ${g.name}`,
          body: offline ? `${g.gatewayId} stopped reporting to ${s.name} (last seen ${when}).` : `${g.gatewayId} is reporting to ${s.name} again.`,
          link: `/${org?.slug ?? ""}/admin?tab=integrations`, // the server's card lists its gateways (D55)
        })),
      );
    }
  }
  return list.length;
}

// Gateway state only (cheap: one list call per server), for timely offline notices.
export async function syncGatewayState(s: Server) {
  if (!s.tenantId) return 0;
  return syncGatewaysOf(s, clientFor(s), false);
}

registerJob({
  name: "lns-gateways",
  everyMs: 2 * 60_000,
  run: async () => {
    for (const s of await ownerDb.select().from(lnsServers)) {
      if (s.provider !== "chirpstackv4" || !s.tenantId) continue;
      await requestScope(async () => {
        await bindTenant(s.organizationId);
        await syncGatewayState(s).catch((e) => console.warn(`[lns] gateway state ${s.name} failed:`, (e as Error).message));
      });
    }
  },
});

registerJob({
  name: "lns-sync",
  everyMs: 15 * 60_000,
  run: async () => {
    // Every org's servers (job leader, no request): owner pool, then each syncs RLS-bound.
    for (const s of await ownerDb.select().from(lnsServers)) {
      if (s.provider === "chirpstackv4" && !s.tenantId) continue;
      await requestScope(async () => {
        await bindTenant(s.organizationId);
        await syncServer(s).catch((e) => console.warn(`[lns] sync ${s.name} failed:`, (e as Error).message));
      });
    }
  },
});
