// D88: the one way a device enters zc8. Every creation path calls registerDevice -- Devices (registry and
// admin), Inventory's "Receive device" (the same Devices form), LoRaWAN registration and network-server
// imports, cameras/recorders, EV chargers, drones. Only catalog models (public.device_models): the model
// decides the device type and kind; gateways carry a Gateway ID, never a DevEUI. The database then gives the
// device its inventory item (trigger inventory.zc8_device_item; none for a "virtual" model) and starts its
// installation history when it has an asset. A site's apply (routes/site-local.ts) is the one exception: it
// copies devices the platform already registered, with the platform's ids.
import { eq } from "drizzle-orm";
import { db } from "../db/client";
import { deviceModelSensors, deviceModels, devices, sensors, type DeviceKind, type Visibility } from "../db/schema";
import { checkLimit } from "../billing/limits";

export const REGISTERED_VIA = ["devices", "inventory", "lorawan", "network-server-import", "video", "ev", "drones", "api"] as const;
export type RegisteredVia = (typeof REGISTERED_VIA)[number];

export class RegisterError extends Error {
  constructor(message: string, public status = 400) {
    super(message);
  }
}

// db, or a transaction on it
type Tx = Pick<typeof db, "select" | "insert" | "update">;

export type RegisterInput = {
  orgId: string;
  model: string; // device_models.code
  via: RegisteredVia;
  createdBy: string | null;
  serial?: string | null;
  devEui?: string | null;
  gatewayId?: string | null;
  mac?: string | null;
  teamId?: string | null;
  visibility?: Visibility;
  assetId?: string | null;
  parentDeviceId?: string | null; // a recorder's channel
  channel?: number | null;
  kind?: DeviceKind; // default: the model's (a recorder's channels are "camera")
  metadata?: Record<string, unknown>;
  catalogSensors?: boolean; // add the model's sensor types as sensors (default true)
  skipLimit?: boolean; // the caller already checked the plan limit (a recorder's channels)
};

const HEX16 = /^[0-9a-f]{16}$/i;

export async function registerDevice(tx: Tx, i: RegisterInput) {
  const [model] = await tx.select().from(deviceModels).where(eq(deviceModels.code, i.model));
  if (!model) throw new RegisterError(`unknown device model "${i.model}": devices are registered from the catalog's models only`);
  const gateway = model.kind === "gateway";
  if (gateway && !HEX16.test(i.gatewayId ?? "")) throw new RegisterError("a gateway needs its Gateway ID (16 hex digits)");
  if (!gateway && i.gatewayId) throw new RegisterError(`${model.code} isn't a gateway model`);
  if (i.devEui && !HEX16.test(i.devEui)) throw new RegisterError("a DevEUI has 16 hex digits");
  if (!i.skipLimit) {
    const over = await checkLimit(i.orgId, "devices");
    if (over) throw new RegisterError(over, 402);
  }
  const [d] = await tx
    .insert(devices)
    .values({
      organization_id: i.orgId,
      device_model: model.code,
      device_type: model.device_type,
      kind: i.kind ?? model.kind,
      gateway_id: gateway ? i.gatewayId!.toLowerCase() : null,
      dev_eui: gateway ? null : i.devEui?.toLowerCase() || null,
      mac_address: i.mac?.toLowerCase() || null,
      serial_number: i.serial?.trim() || null,
      team_id: i.teamId || null,
      visibility: i.visibility ?? "org",
      asset_id: i.assetId || null,
      parent_device_id: i.parentDeviceId ?? null,
      channel: i.channel ?? null,
      metadata: { ...(i.metadata ?? {}), registeredVia: i.via },
      created_by: i.createdBy,
    })
    .returning();
  if (i.catalogSensors !== false && model.kind !== "gateway") {
    const types = await tx.select({ type: deviceModelSensors.sensor_type }).from(deviceModelSensors).where(eq(deviceModelSensors.device_model_id, model.id));
    if (types.length) await tx.insert(sensors).values(types.map((x) => ({ organization_id: i.orgId, device_id: d!.id, sensor_type: x.type })));
  }
  return d!;
}

// Postgres errors a registration can hit, as user-facing answers.
export function registerFailure(err: unknown): { status: number; error: string } | null {
  if (err instanceof RegisterError) return { status: err.status, error: err.message };
  const code = (err as { cause?: { errno?: string } })?.cause?.errno ?? (err as { errno?: string })?.errno;
  if (code === "23503") return { status: 400, error: "team, asset or model isn't part of this organization / catalog" };
  if (code === "23505") return { status: 409, error: "a device with this DevEUI, Gateway ID or serial is already registered" };
  return null;
}
