// Command engine (DECISIONS.md D33) end to end against a fake ChirpStack (gRPC-web on localhost):
// job -> enqueue -> txack/ack/uplink events (simulated as services/input/lns would write them) ->
// next step / retry / done. Nothing reaches a real network server; every row is removed after.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { and, desc, eq } from "drizzle-orm";
import * as dev from "@chirpstack/chirpstack-api/api/device_pb";
import { ownerDb as db } from "../src/db/client";
import { organization } from "../src/db/auth/schema";
import { devices } from "../src/db/schema";
import { items } from "../src/db/inventory/schema";
import { commandJobs, deviceConfigs, lnsApplications, lnsDevices, lnsDownlinks, lnsServers, lnsUplinks, modelCapabilities } from "../src/db/lns/schema";
import { encryptSecret } from "../src/lib/secrets";
import { applySettings, processDeviceForTest, sendCommand, startRotation } from "../src/lns/engine";
import { SEED_ORG } from "../scripts/seed-identity";

// ---- fake ChirpStack ----
const enqueued: { devEui: string; fPort: number; hex: string; confirmed: boolean; id: string }[] = [];
const inQueue = new Set<string>();
function grpcWeb(msg: { serializeBinary(): Uint8Array }) {
  const body = msg.serializeBinary();
  const trailer = new TextEncoder().encode("grpc-status:0\r\n");
  const out = new Uint8Array(5 + body.length + 5 + trailer.length);
  new DataView(out.buffer).setUint32(1, body.length);
  out.set(body, 5);
  out[5 + body.length] = 0x80;
  new DataView(out.buffer).setUint32(5 + body.length + 1, trailer.length);
  out.set(trailer, 10 + body.length);
  return new Response(out, { headers: { "content-type": "application/grpc-web+proto" } });
}
const fake = Bun.serve({
  port: 0,
  async fetch(req) {
    const path = new URL(req.url).pathname;
    const buf = new Uint8Array(await req.arrayBuffer()).subarray(5);
    if (path === "/api.DeviceService/Enqueue") {
      const item = dev.EnqueueDeviceQueueItemRequest.deserializeBinary(buf).getQueueItem()!;
      const id = `q-${enqueued.length + 1}`;
      enqueued.push({ devEui: item.getDevEui(), fPort: item.getFPort(), hex: Buffer.from(item.getData_asU8()).toString("hex"), confirmed: item.getConfirmed(), id });
      inQueue.add(id);
      const res = new dev.EnqueueDeviceQueueItemResponse();
      res.setId(id);
      return grpcWeb(res);
    }
    if (path === "/api.DeviceService/GetQueue") {
      const res = new dev.GetDeviceQueueItemsResponse();
      res.setResultList([...inQueue].map((id) => {
        const i = new dev.DeviceQueueItem();
        i.setId(id);
        return i;
      }));
      return grpcWeb(res);
    }
    return new Response("not found", { status: 404 });
  },
});

let orgId = "";
let serverId = "";
const created: string[] = [];
let savedFrame: unknown = null;

async function testDevice(model: string, devEui: string) {
  const [d] = await db.insert(devices).values({ organization_id: orgId, device_model: model, device_type: "lorawan", dev_eui: devEui, serial_number: "engine-test" }).returning();
  created.push(d!.id);
  const [app] = await db.select().from(lnsApplications).where(eq(lnsApplications.serverId, serverId));
  const [l] = await db.insert(lnsDevices).values({ organizationId: orgId, serverId, applicationId: app!.id, devEui, name: `engine-test-${model}`, registryDeviceId: d!.id }).returning();
  return { device: d!, lns: l! };
}
const lastDownlink = async (deviceId: string) => (await db.select().from(lnsDownlinks).where(eq(lnsDownlinks.registryDeviceId, deviceId)).orderBy(desc(lnsDownlinks.createdAt)).limit(1))[0]!;
const job = async (id: string) => (await db.select().from(commandJobs).where(eq(commandJobs.id, id)))[0]!;
// What services/input/lns writes on txack / ack / up.
const markSent = (id: string, at = new Date()) => db.update(lnsDownlinks).set({ status: "sent", sentAt: at }).where(eq(lnsDownlinks.id, id));
const markDelivered = (id: string) => db.update(lnsDownlinks).set({ status: "delivered", ackedAt: new Date() }).where(eq(lnsDownlinks.id, id));
const uplink = (lnsDeviceId: string, devEui: string, sensorTypes: string[]) =>
  db.insert(lnsUplinks).values({ organizationId: orgId, serverId, lnsDeviceId, devEui, receivedAt: new Date(Date.now() + 1000), sensorTypes });

beforeAll(async () => {
  const [org] = await db.select().from(organization).where(eq(organization.slug, SEED_ORG));
  orgId = org!.id;
  const [srv] = await db
    .insert(lnsServers)
    .values({ organizationId: orgId, name: "engine-test (fake)", apiUrl: `http://localhost:${fake.port}`, apiKeyEnc: encryptSecret("test-key"), tenantId: "t", mqttUrl: "tcp://fake:1883" })
    .returning();
  serverId = srv!.id;
  await db.insert(lnsApplications).values({ organizationId: orgId, serverId, externalId: "app-1", name: "engine-test" });
  const [cap] = await db.select().from(modelCapabilities).where(eq(modelCapabilities.deviceModel, "ks3000_lora"));
  savedFrame = cap?.measurementFrame ?? null;
});

afterAll(async () => {
  await db.delete(lnsServers).where(eq(lnsServers.id, serverId)); // cascades the lns rows
  for (const id of created) {
    await db.delete(items).where(eq(items.deviceId, id)); // the item the database made for it (D86)
    await db.delete(devices).where(eq(devices.id, id)); // cascades configs/jobs
  }
  await db.update(modelCapabilities).set({ measurementFrame: savedFrame as never }).where(eq(modelCapabilities.deviceModel, "ks3000_lora"));
  fake.stop(true);
});

describe("command engine", () => {
  test("a confirmed command waits for the device's ack", async () => {
    const { device } = await testDevice("uc300", "fffe000000000001");
    const r = await sendCommand({ device, userId: null, source: "manual", name: "reboot" });
    expect(r.kind).toBe("job");
    const sent = enqueued.at(-1)!;
    expect(sent).toMatchObject({ devEui: "fffe000000000001", fPort: 85, hex: "ff10ff", confirmed: true });
    const dl = await lastDownlink(device.id);
    expect(dl.status).toBe("queued");
    expect(dl.queueItemId).toBe(sent.id);

    await markSent(dl.id);
    await processDeviceForTest(device.id);
    if (r.kind !== "job") throw new Error("unreachable");
    expect((await job(r.job.id)).status).toBe("running"); // transmitted, not yet acknowledged

    await markDelivered(dl.id);
    await processDeviceForTest(device.id);
    expect((await job(r.job.id)).status).toBe("done");
  });

  test("settings send only the diff, packed, and record the applied version", async () => {
    const { device } = await testDevice("uc300", "fffe000000000002");
    await db.insert(deviceConfigs).values({ organizationId: orgId, registryDeviceId: device.id, kind: "settings", desired: { collection_interval: 300, report_interval: 600 } });
    const j = await applySettings({ device, userId: null, source: "manual" });
    expect(j!.steps).toHaveLength(1); // two commands, one downlink
    expect(enqueued.at(-1)!.hex).toBe("ff022c01ff035802");
    await markDelivered((await lastDownlink(device.id)).id);
    await processDeviceForTest(device.id);
    expect((await job(j!.id)).status).toBe("done");
    const [cfg] = await db.select().from(deviceConfigs).where(eq(deviceConfigs.registryDeviceId, device.id));
    expect(cfg!.appliedVersion).toBe(1);
    // Nothing changed since: applying again sends nothing.
    expect(await applySettings({ device, userId: null, source: "manual" })).toBeNull();
  });

  test("a rotation advances when the uplink carries the page, retries when it doesn't", async () => {
    await db.update(modelCapabilities).set({ measurementFrame: { fPort: 7, prefixHex: "a0", countByte: true, suffixHex: "", maxIds: 2 } }).where(eq(modelCapabilities.deviceModel, "ks3000_lora"));
    const { device, lns } = await testDevice("ks3000_lora", "fffe000000000003");
    await db.insert(deviceConfigs).values({ organizationId: orgId, registryDeviceId: device.id, kind: "measurements", desired: { pinned: ["power_p_total"], rotating: ["current_i1", "current_i2"] } });
    const j = await startRotation({ device, userId: null, source: "manual" });
    expect(j.steps.map((s) => s.expect)).toEqual([["power_p_total", "current_i1"], ["power_p_total", "current_i2"]]);
    expect(enqueued.at(-1)).toMatchObject({ fPort: 7, hex: "a002" + "10" + "09", confirmed: false }); // count 2, P total 0x10, I1 0x09

    const p1 = await lastDownlink(device.id);
    await markSent(p1.id, new Date(Date.now() - 500));
    await uplink(lns.id, lns.devEui, ["power_p_total", "current_i1"]);
    await processDeviceForTest(device.id); // verified -> step 2
    expect((await job(j.id)).step).toBe(1);
    await processDeviceForTest(device.id); // enqueue page 2
    expect(enqueued.at(-1)!.hex).toBe("a002100a");

    const p2 = await lastDownlink(device.id);
    await markSent(p2.id, new Date(Date.now() - 500));
    await uplink(lns.id, lns.devEui, ["power_p_total", "current_i1"]); // still the old page
    await uplink(lns.id, lns.devEui, ["power_p_total", "current_i1"]);
    await processDeviceForTest(device.id);
    const after = await job(j.id);
    expect(after.step).toBe(1);
    expect(after.attempts).toBe(1);
    expect(after.error).toContain("current_i2");
    await processDeviceForTest(device.id); // re-sends page 2
    const resent = await db.select().from(lnsDownlinks).where(and(eq(lnsDownlinks.jobId, j.id), eq(lnsDownlinks.jobStep, 1)));
    expect(resent).toHaveLength(2);
  });
});
