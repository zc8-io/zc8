// The API replicas' own bus (DECISIONS.md D48): a message published here reaches every replica,
// including the publisher -- core NATS `api.{subject}` (the api user may pub/sub api.>). It's how
// live, per-process state (WebLab frames, parameters, watchers, expiry) stays the same on every
// replica, so apps/api scales out behind any load balancer without sticky sessions. Without NATS
// (NATS_URL/NATS_API_CREDS unset: one replica by definition) it is an in-process dispatcher.
//
// Fire-and-forget, at most once: for state that is also in Postgres or re-sent periodically --
// never the only copy of anything.
import { natsAvailable, natsConnection } from "./nats";

type Handler = (subject: string, data: unknown) => void;
const local: { pattern: string; handler: Handler }[] = [];

// NATS wildcard match: `*` = one token, `>` = the rest.
export function matches(pattern: string, subject: string): boolean {
  const p = pattern.split(".");
  const s = subject.split(".");
  for (let i = 0; i < p.length; i++) {
    if (p[i] === ">") return s.length > i;
    if (i >= s.length || (p[i] !== "*" && p[i] !== s[i])) return false;
  }
  return p.length === s.length;
}

function deliverLocal(subject: string, data: unknown) {
  for (const l of local) if (matches(l.pattern, subject)) l.handler(subject, data);
}

export function busPublish(subject: string, data: unknown = null): void {
  if (!natsAvailable()) return deliverLocal(subject, data);
  natsConnection()
    .then((nc) => nc.publish(`api.${subject}`, JSON.stringify(data)))
    .catch((err) => {
      // NATS down: at least this replica stays consistent with itself.
      console.warn(`[bus] ${subject}: NATS publish failed, delivered locally only:`, (err as Error).message);
      deliverLocal(subject, data);
    });
}

export function busSubscribe(pattern: string, handler: Handler): () => void {
  if (!natsAvailable()) {
    const entry = { pattern, handler };
    local.push(entry);
    return () => void local.splice(local.indexOf(entry), 1);
  }
  let stop = false;
  let unsub = () => {
    stop = true;
  };
  natsConnection()
    .then((nc) => {
      if (stop) return;
      const sub = nc.subscribe(`api.${pattern}`, {
        callback: (err, msg) => {
          if (err) return;
          let data: unknown = null;
          try {
            data = msg.data.length ? msg.json() : null;
          } catch {
            return;
          }
          handler(msg.subject.slice(4), data);
        },
      });
      unsub = () => sub.unsubscribe();
    })
    .catch((err) => console.error(`[bus] subscribe ${pattern} failed:`, (err as Error).message));
  return () => unsub();
}

// This process, for messages that carry per-replica facts (e.g. how many browsers it serves).
export const REPLICA_ID = Bun.randomUUIDv7();
