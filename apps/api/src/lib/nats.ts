// apps/api's own NATS connection (apps/docs/src/content/docs/engineering/nats-design.md §4: the "api" user -- publish commands,
// read/write KV LAST/GAPS). Lazy: opened on first use, reused after. NATS_URL + NATS_API_CREDS
// (path to api.creds); unset -> natsAvailable() is false and NATS-backed routes answer 503.
import { connect, credsAuthenticator, type NatsConnection } from "@nats-io/transport-node";
import { Kvm, type KV } from "@nats-io/kv";
import { setting } from "../settings/store";

let conn: Promise<NatsConnection> | null = null;
const buckets = new Map<string, Promise<KV>>();

export const natsAvailable = () => Boolean(setting("nats.url") && setting("nats.apiCreds"));

function nc(): Promise<NatsConnection> {
  if (!conn) {
    conn = connect({
      servers: setting("nats.url")!.split(","),
      authenticator: credsAuthenticator(new TextEncoder().encode(setting("nats.apiCreds")!)),
      name: "api",
      maxReconnectAttempts: -1,
    }).catch((err) => {
      conn = null; // retry on the next call instead of caching the failure
      throw err;
    });
  }
  return conn;
}

export async function kvBucket(name: string): Promise<KV> {
  let b = buckets.get(name);
  if (!b) {
    b = nc().then((c) => new Kvm(c).open(name));
    b.catch(() => buckets.delete(name));
    buckets.set(name, b);
  }
  return b;
}

// JetStream publishing (commands.{org}.{device} for NATS devices -- src/lns/engine.ts).
export async function jetstreamClient() {
  const { jetstream } = await import("@nats-io/jetstream");
  return jetstream(await nc());
}

// Core NATS on the api connection (display agents, DECISIONS.md D34).
export const natsConnection = () => nc();
