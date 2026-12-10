// Device-facing endpoints (apps/docs/src/content/docs/engineering/decisions.md D14).
//
//   GET /api/devices/:device/gaps -> { last_seq, gaps: [[first, last], ...] }
//
// The sequence ranges services/parser has seen missing for this device (NATS KV GAPS, key
// {org}.{device}) -- what the device should backfill through services/input/upload. Callers: the
// device itself (Authorization: Bearer zd1_{device}_{secret}) or a signed-in user whose active
// org owns the device and has the registry app. :device may be the uuid or its 32-hex token.
import { Elysia, t } from "elysia";
import { createHash, timingSafeEqual } from "node:crypto";
import { eq } from "drizzle-orm";
import { subjectToken } from "@zc8/types";
import { db } from "../db/client";
import { deviceCredentials, devices } from "../db/schema";
import { isDenied, resolveAccess } from "../access/guard";
import { kvBucket, natsAvailable } from "../lib/nats";

const HEX32 = /^[0-9a-f]{32}$/;
const toUuid = (hex: string) => `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;

export const deviceRoutes = new Elysia().get(
  "/api/devices/:device/gaps",
  async ({ params, request, set }) => {
    const raw = params.device.toLowerCase();
    const id = HEX32.test(raw) ? toUuid(raw) : raw;
    const [device] = await db
      .select({ id: devices.id, org: devices.organization_id, allow: devices.allow, sha: deviceCredentials.secret_sha256, active: deviceCredentials.active })
      .from(devices)
      .leftJoin(deviceCredentials, eq(deviceCredentials.device_id, devices.id))
      .where(eq(devices.id, id))
      .catch(() => []);

    // Auth: the device's own token, else a registry-app user of the owning org. Same 404 for
    // "no such device" and "not yours".
    const header = request.headers.get("authorization") ?? "";
    let allowed = false;
    if (header.startsWith("Bearer zd1_") && device?.sha && device.active && device.allow) {
      const [, tokenDevice, secret] = header.slice(7).split("_");
      if (tokenDevice === subjectToken(device.id) && secret) {
        const got = Buffer.from(createHash("sha256").update(secret).digest("hex"));
        allowed = got.length === device.sha.length && timingSafeEqual(got, Buffer.from(device.sha));
      }
    } else {
      const access = await resolveAccess(request, ["devices"]);
      allowed = !isDenied(access) && device !== undefined && (access.kind === "service" || access.orgId === device.org);
      if (isDenied(access) && access.status === 401 && !header) {
        set.status = 401;
        return { error: "device token or sign-in required" };
      }
    }
    if (!device || !allowed) {
      set.status = 404;
      return { error: "not found" };
    }
    if (!natsAvailable()) {
      set.status = 503;
      return { error: "NATS not configured on this API (NATS_URL, NATS_API_CREDS)" };
    }
    try {
      const kv = await kvBucket("GAPS");
      const entry = await kv.get(`${subjectToken(device.org)}.${subjectToken(device.id)}`);
      if (!entry || entry.operation !== "PUT" || entry.length === 0) return { last_seq: 0, gaps: [] };
      const state = entry.json<{ last_seq: number; gaps?: [number, number][] }>();
      return { last_seq: state.last_seq, gaps: state.gaps ?? [] };
    } catch (err) {
      console.error("[gaps]", err);
      set.status = 503;
      return { error: "NATS unavailable, retry" };
    }
  },
  { params: t.Object({ device: t.String() }), detail: { summary: "A device's missing sequence ranges (KV GAPS)", tags: ["devices"] } },
);
