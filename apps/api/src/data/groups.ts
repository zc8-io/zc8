// What a group (DECISIONS.md D58) reaches, for everything that targets one: commands, alert rules,
// reports. Read fresh each time, so a rule or a scheduled report follows the group's current members.
// Callers may be cross-org background jobs: owner pool, always filtered by the group's own org.
import { and, asc, eq, inArray } from "drizzle-orm";
import { teamRights } from "../access/team-rights";
import { ownerDb } from "../db/client";
import { assetGroupAssets, deviceGroupDevices, deviceGroups, devices, sensorGroupSensors, sensors, type GroupKind } from "../db/schema";

export type Device = typeof devices.$inferSelect;
// One watched stream: a device's readings of the rule's sensor type, or one specific sensor.
export type GroupTarget = { device: Device; sensorId: string | null };

export async function groupOf(orgId: string, groupId: string) {
  const [g] = await ownerDb.select().from(deviceGroups).where(and(eq(deviceGroups.id, groupId), eq(deviceGroups.organization_id, orgId)));
  return g ?? null;
}

async function memberIds(g: { id: string; kind: GroupKind }) {
  if (g.kind === "device") return (await ownerDb.select({ id: deviceGroupDevices.device_id }).from(deviceGroupDevices).where(eq(deviceGroupDevices.device_group_id, g.id))).map((r) => r.id);
  if (g.kind === "asset") return (await ownerDb.select({ id: assetGroupAssets.asset_id }).from(assetGroupAssets).where(eq(assetGroupAssets.group_id, g.id))).map((r) => r.id);
  return (await ownerDb.select({ id: sensorGroupSensors.sensor_id }).from(sensorGroupSensors).where(eq(sensorGroupSensors.group_id, g.id))).map((r) => r.id);
}

// The streams a group stands for: a device group = its devices; an asset group = the devices on its
// assets and the sensors located there (a sensor's own asset overrides its device's); a sensor group =
// exactly its sensors.
export async function groupTargets(orgId: string, g: { id: string; kind: GroupKind }): Promise<GroupTarget[]> {
  const ids = await memberIds(g);
  if (!ids.length) return [];
  if (g.kind === "device") return (await ownerDb.select().from(devices).where(and(eq(devices.organization_id, orgId), inArray(devices.id, ids)))).map((device) => ({ device, sensorId: null }));
  if (g.kind === "asset") {
    const onAssets = await ownerDb.select().from(devices).where(and(eq(devices.organization_id, orgId), inArray(devices.asset_id, ids)));
    const located = await ownerDb.select({ sensorId: sensors.id, deviceId: sensors.device_id }).from(sensors).where(and(eq(sensors.organization_id, orgId), inArray(sensors.asset_id, ids)));
    const have = new Set(onAssets.map((d) => d.id));
    const extra = located.filter((s) => !have.has(s.deviceId));
    const extraDevices = extra.length ? await ownerDb.select().from(devices).where(and(eq(devices.organization_id, orgId), inArray(devices.id, [...new Set(extra.map((s) => s.deviceId))]))) : [];
    const byId = new Map(extraDevices.map((d) => [d.id, d]));
    return [...onAssets.map((device) => ({ device, sensorId: null })), ...extra.flatMap((s) => (byId.get(s.deviceId) ? [{ device: byId.get(s.deviceId)!, sensorId: s.sensorId }] : []))];
  }
  const rows = await ownerDb
    .select({ sensorId: sensors.id, device: devices })
    .from(sensors)
    .innerJoin(devices, eq(devices.id, sensors.device_id))
    .where(and(eq(sensors.organization_id, orgId), inArray(sensors.id, ids)));
  return rows.map((r) => ({ device: r.device, sensorId: r.sensorId }));
}

// The devices a group reaches (commands, configuration): each once.
export async function groupDevices(orgId: string, g: { id: string; kind: GroupKind }): Promise<Device[]> {
  const seen = new Map<string, Device>();
  for (const t of await groupTargets(orgId, g)) seen.set(t.device.id, t.device);
  return [...seen.values()];
}

// A report selection with groups expanded into assets / devices / sensors (resolved at render time).
export async function expandGroups<T extends { assets?: string[]; devices?: string[]; sensors?: string[]; groups?: string[] }>(orgId: string, sel: T): Promise<T> {
  if (!sel.groups?.length) return sel;
  const groups = await ownerDb.select().from(deviceGroups).where(and(eq(deviceGroups.organization_id, orgId), inArray(deviceGroups.id, sel.groups)));
  const out = { ...sel, assets: [...(sel.assets ?? [])], devices: [...(sel.devices ?? [])], sensors: [...(sel.sensors ?? [])] };
  for (const g of groups) {
    const ids = await memberIds(g);
    (g.kind === "device" ? out.devices : g.kind === "asset" ? out.assets : out.sensors).push(...ids);
  }
  return out;
}

export const deviceLabel = (d: Pick<Device, "device_model" | "serial_number" | "dev_eui" | "mac_address" | "gateway_id" | "id">) =>
  `${d.device_model.toUpperCase()} · ${d.serial_number ?? d.dev_eui ?? d.gateway_id ?? d.mac_address ?? d.id.slice(-8)}`;


// Groups a user may pick (alerts, reports): org/public ones and their own teams' team-only ones;
// owners/admins see all.
export async function visibleGroups(orgId: string, who: { userId: string; role: string | null }) {
  const rights = await teamRights({ kind: "user", userId: who.userId, orgId, orgSlug: "", role: who.role ?? "member" });
  const rows = await ownerDb
    .select({ id: deviceGroups.id, name: deviceGroups.name, kind: deviceGroups.kind, teamId: deviceGroups.team_id, visibility: deviceGroups.visibility })
    .from(deviceGroups)
    .where(eq(deviceGroups.organization_id, orgId))
    .orderBy(asc(deviceGroups.name));
  return rows.filter((g) => rights.orgAdmin || g.visibility !== "team" || rights.member.has(g.teamId));
}
