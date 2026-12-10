// Device NATS credentials (apps/docs/src/content/docs/engineering/nats-design.md §6): a random secret, stored only as SHA-256 in
// public.device_credentials, returned exactly once as the device token zd1_{device}_{secret}
// ({device} = 32-hex subject token). services/nats-auth and services/input/upload verify it via
// packages/go-infra/postgres (cached 60s, so a rotation/revocation takes up to a minute).
import { createHash, randomBytes } from "crypto";
import { eq } from "drizzle-orm";
import { subjectToken } from "@zc8/types";
import { db } from "../db/client";
import { deviceCredentials } from "../db/schema";

export async function issueDeviceCredential(deviceId: string): Promise<{ token: string; secret: string }> {
  const secret = randomBytes(24).toString("hex");
  const secret_sha256 = createHash("sha256").update(secret).digest("hex");
  await db
    .insert(deviceCredentials)
    .values({ device_id: deviceId, secret_sha256 })
    .onConflictDoUpdate({ target: deviceCredentials.device_id, set: { secret_sha256, rotated_at: new Date(), active: true } });
  return { token: `zd1_${subjectToken(deviceId)}_${secret}`, secret };
}

export async function revokeDeviceCredential(deviceId: string): Promise<void> {
  await db.update(deviceCredentials).set({ active: false, rotated_at: new Date() }).where(eq(deviceCredentials.device_id, deviceId));
}
