// D81: a registry device and its inventory item (apps/docs/src/content/docs/apps/campus.md, Inventory).
// The item is the physical object as company property, with the org's inventory number (typed or scanned
// from the org's own asset system's barcode); the device is that item's telemetry identity; the asset is
// where it is mounted. One-to-one and optional (inventory.items.device_id, unique).
//
// One source of truth for "where": the device's mount (public.devices.asset_id). D86: every device has its
// item (created with it by the database, inventory.zc8_device_item), whose asset and status follow the
// device's mount through the same trigger; the history is public.device_installations. Inventory refuses to
// change a device item's asset on its own.
import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "../db/client";
import { devices } from "../db/schema";
import { items, movements } from "../db/inventory/schema";

// deviceId -> inventory number, for device lists.
export async function inventoryCodes(orgId: string | null, deviceIds: string[]): Promise<Map<string, string | null>> {
  if (!deviceIds.length) return new Map();
  const rows = await db
    .select({ deviceId: items.deviceId, code: items.code })
    .from(items)
    .where(and(inArray(items.deviceId, deviceIds), orgId ? eq(items.organizationId, orgId) : undefined));
  return new Map(rows.filter((r) => r.deviceId).map((r) => [r.deviceId!, r.code]));
}

// Give a device its inventory number: link the item that has it, or create that item; null unlinks
// (the item stays, as company property, just no longer that device).
export async function setDeviceInventory(orgId: string, deviceId: string, code: string | null, userId: string | null): Promise<{ error: string; status: number } | { code: string | null; created: boolean }> {
  const [d] = await db.select().from(devices).where(and(eq(devices.id, deviceId), eq(devices.organization_id, orgId)));
  if (!d) return { error: "device not found", status: 404 };
  const [current] = await db.select().from(items).where(eq(items.deviceId, d.id));
  if (code === null) {
    if (current) {
      await db.update(items).set({ deviceId: null, updatedAt: new Date() }).where(eq(items.id, current.id));
      await db.insert(movements).values({ organizationId: orgId, itemId: current.id, kind: "edit", note: "device unlinked", byUserId: userId });
    }
    return { code: null, created: false };
  }
  const number = code.trim();
  if (!number || number.length > 80) return { error: "the inventory number must have 1 to 80 characters", status: 400 };
  const [byCode] = await db.select().from(items).where(and(eq(items.organizationId, orgId), sql`lower(${items.code}) = lower(${number})`));
  if (byCode?.deviceId && byCode.deviceId !== d.id) return { error: `inventory number ${byCode.code} already belongs to another device`, status: 409 };
  // the device's own item has no number yet, or another one, and no other item has this number: label it
  if (current && !byCode) {
    await db.update(items).set({ code: number, updatedAt: new Date() }).where(eq(items.id, current.id));
    await db.insert(movements).values({ organizationId: orgId, itemId: current.id, kind: "edit", note: `inventory number ${current.code ?? "(none)"} -> ${number}`, byUserId: userId });
    return { code: number, created: false };
  }
  if (current && current.id !== byCode?.id) {
    // the number is on another item (received and labeled before the device was registered): that item is
    // the device. The device's own item goes away if it was only the automatic placeholder, else stays, unlinked.
    const history = await db.select({ kind: movements.kind }).from(movements).where(eq(movements.itemId, current.id));
    const placeholder = !current.code && !current.locationId && !current.holderUserId && !current.notes && history.every((m) => m.kind === "created" || m.kind === "install");
    if (placeholder) await db.delete(items).where(eq(items.id, current.id));
    else {
      await db.update(items).set({ deviceId: null, updatedAt: new Date() }).where(eq(items.id, current.id));
      await db.insert(movements).values({ organizationId: orgId, itemId: current.id, kind: "edit", note: "device moved to another inventory number", byUserId: userId });
    }
  }
  if (byCode) {
    await db.update(items).set({ deviceId: d.id, assetId: d.asset_id, status: d.asset_id ? "installed" : byCode.status, updatedAt: new Date() }).where(eq(items.id, byCode.id));
    await db.insert(movements).values({ organizationId: orgId, itemId: byCode.id, kind: "edit", note: "linked to its registry device", byUserId: userId });
    return { code: byCode.code, created: false };
  }
  const [it] = await db
    .insert(items)
    .values({
      organizationId: orgId,
      teamId: d.team_id,
      code: number,
      name: [d.device_model.toUpperCase(), d.serial_number ?? d.dev_eui ?? d.mac_address].filter(Boolean).join(" · "),
      category: "device",
      serialNumber: d.serial_number,
      status: d.asset_id ? "installed" : "in_use",
      deviceId: d.id,
      assetId: d.asset_id,
      createdBy: userId,
    })
    .returning();
  await db.insert(movements).values({ organizationId: orgId, itemId: it!.id, kind: "created", toStatus: it!.status, note: "from its registry device", byUserId: userId });
  return { code: it!.code, created: true };
}
