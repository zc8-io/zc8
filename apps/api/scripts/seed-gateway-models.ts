// D37: gateway models in the platform catalog, so gateways can be registered. "lorawan_gateway" is a
// generic fallback for any make; add specific models (vendor + model code, kind "gateway") in the
// platform console as they are installed. Idempotent.
//   bun scripts/seed-gateway-models.ts
import { eq } from "drizzle-orm";
import { ownerDb as db } from "../src/db/client";
import { deviceModels, deviceVendors } from "../src/db/schema";

let [vendor] = await db.select().from(deviceVendors).where(eq(deviceVendors.code, "generic"));
if (!vendor) [vendor] = await db.insert(deviceVendors).values({ code: "generic", name: "Generic" }).returning();
await db
  .insert(deviceModels)
  .values({ vendor_id: vendor!.id, code: "lorawan_gateway", name: "LoRaWAN gateway", device_type: "lorawan", kind: "gateway", description: "Any LoRaWAN gateway (generic model)" })
  .onConflictDoUpdate({ target: deviceModels.code, set: { kind: "gateway" } });
console.log("gateway model lorawan_gateway ready");
process.exit(0);
