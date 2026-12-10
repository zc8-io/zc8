// The org's sensors with their device and asset, for pickers (reports, alerts) and for resolving a
// selection of assets/devices/sensors into sensors. Uses `db`: the caller must have bound the
// request (or job) to the org first, so RLS confines it to that org.
import { eq } from "drizzle-orm";
import { db } from "../db/client";
import type { DeviceScope } from "../access/app-view";
import { assets, devices, sensors } from "../db/schema";

export type SensorRef = {
  sensorId: string;
  sensorType: string;
  sensorName: string | null;
  deviceIndex: number | null;
  deviceId: string;
  deviceModel: string;
  deviceLabel: string;
  // The device's full hardware identifier: DevEUI (LoRaWAN), else MAC, else serial, else its id.
  deviceIdentifier: string;
  devEui: string | null;
  search: string; // every identifier of the device (DevEUI, MAC, serial), for pickers
  assetId: string | null;
  assetName: string | null;
  label: string;
};

// scope: the caller's view (src/access/app-view.ts, D43) -- devices it doesn't show (restricted to
// other teams, outside a team view's grant) are left out with their sensors; null = every device.
export async function listOrgSensors(
  orgId: string,
  scope: DeviceScope | null = null,
): Promise<{ sensors: SensorRef[]; assets: { id: string; name: string }[]; devices: { id: string; label: string; assetId: string | null }[] }> {
  const [sRows, allDevices, aRows] = await Promise.all([
    db.select().from(sensors).where(eq(sensors.organization_id, orgId)),
    db.select().from(devices).where(eq(devices.organization_id, orgId)),
    db.select({ id: assets.id, name: assets.asset_name, parent: assets.parent_asset_id }).from(assets).where(eq(assets.organization_id, orgId)),
  ]);
  const parentOf = new Map(aRows.map((a) => [a.id, a.parent]));
  const chain = (id: string | null) => {
    const out: string[] = [];
    for (let cur = id, i = 0; cur && i < 12; cur = parentOf.get(cur) ?? null, i++) out.push(cur);
    return out;
  };
  const dRows = scope ? allDevices.filter((d) => scope.sees(d, chain(d.asset_id))) : allDevices;
  const assetName = new Map(aRows.map((a) => [a.id, a.name]));
  // The network identity first (DevEUI for LoRaWAN, MAC for Wi-Fi): it's what people search for and
  // what the reports print. Milesight serials look like a scrambled DevEUI, so a serial-first label
  // hid the DevEUI. Every identifier stays searchable (`search`).
  const deviceLabel = (d: (typeof dRows)[number]) =>
    `${d.device_model.toUpperCase()} · ${d.dev_eui ?? d.mac_address ?? d.serial_number ?? d.id.slice(0, 8)}`;
  const deviceSearch = (d: (typeof dRows)[number]) => [d.dev_eui, d.mac_address, d.serial_number].filter(Boolean).join(" ");
  const byDevice = new Map(dRows.map((d) => [d.id, d]));
  const refs: SensorRef[] = [];
  for (const s of sRows) {
    const d = byDevice.get(s.device_id);
    if (!d) continue;
    const assetId = s.asset_id ?? d.asset_id ?? null;
    const aName = assetId ? (assetName.get(assetId) ?? null) : null;
    const dl = deviceLabel(d);
    const what = s.sensor_name || s.sensor_type + (s.device_index != null ? ` #${s.device_index}` : "");
    refs.push({
      sensorId: s.id,
      sensorType: s.sensor_type,
      sensorName: s.sensor_name,
      deviceIndex: s.device_index,
      deviceId: d.id,
      deviceModel: d.device_model,
      deviceLabel: dl,
      deviceIdentifier: d.dev_eui ?? d.mac_address ?? d.serial_number ?? d.id,
      devEui: d.dev_eui ?? null,
      assetId,
      assetName: aName,
      label: `${aName ?? dl} · ${what}`,
      search: deviceSearch(d),
    });
  }
  refs.sort((a, b) => a.label.localeCompare(b.label));
  return {
    sensors: refs,
    assets: aRows.map(({ id, name }) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name)),
    devices: dRows.map((d) => ({ id: d.id, label: deviceLabel(d), assetId: d.asset_id, search: deviceSearch(d) })).sort((a, b) => a.label.localeCompare(b.label)),
  };
}

// Union of: the selected sensors, every sensor of the selected devices, every sensor located at the
// selected assets (a sensor's asset is its own override, else its device's).
export function resolveSelection(all: SensorRef[], sel: { assets?: string[]; devices?: string[]; sensors?: string[] }): SensorRef[] {
  const a = new Set(sel.assets ?? []);
  const d = new Set(sel.devices ?? []);
  const s = new Set(sel.sensors ?? []);
  return all.filter((r) => s.has(r.sensorId) || d.has(r.deviceId) || (r.assetId !== null && a.has(r.assetId)));
}
