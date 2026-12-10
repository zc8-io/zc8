// Service NATS credentials (transport.service_credentials): random secret, SHA-256 for
// services/nats-auth to verify, AES-GCM copy for the worker process (packages/go-integration) to
// present as zs1_{service}_{secret}. Generated with every new service; rotate to invalidate.
import { createHash, randomBytes } from "crypto";
import { encryptSecret } from "../lib/secrets";
import { serviceCredentials } from "../db/transport/schema";
import type { db as Db } from "../db/client";

type Tx = Pick<typeof Db, "insert">;

export async function issueServiceCredential(tx: Tx, serviceId: string): Promise<void> {
  const secret = randomBytes(24).toString("hex");
  const values = {
    service_id: serviceId,
    secret_sha256: createHash("sha256").update(secret).digest("hex"),
    secret_enc: encryptSecret(secret),
    active: true,
  };
  await tx
    .insert(serviceCredentials)
    .values(values)
    .onConflictDoUpdate({ target: serviceCredentials.service_id, set: { ...values, rotated_at: new Date() } });
}
