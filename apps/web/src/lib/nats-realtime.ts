import {
  wsconnect,
  credsAuthenticator,
  tokenAuthenticator,
  type NatsConnection,
} from "@nats-io/nats-core";
import { API_URL } from "@/lib/host";

// Browser NATS client for rt.{org}.{team}.{vis}.{device} live charts (apps/docs/src/content/docs/engineering/nats-design.md
// §4, §5). Supersedes src/lib/nats.ts's unauthenticated wsconnect -- that file subscribed the
// old zc2x.js.telemetry.> subject with no auth at all, since nats-auth didn't exist yet when
// it was written. Left in place for src/features/can2 (a different, unrelated pipeline); this
// file is only for the rt.* subjects the new NATS design publishes.
//
// userId/org come from the real Better Auth session cookie (credentials: "include") now --
// apps/api/src/routes/nats.ts reads it server-side via auth.api.getSession, no params needed.

// Refreshed well inside the token's own ≤15min TTL (apps/docs/src/content/docs/engineering/nats-design.md §4) so there's always
// a non-expired token ready by the time nats.ws's tokenAuthenticator needs one -- see the
// comment on REFRESH_INTERVAL_MS below for why this can't simply hook nats.ws's actual
// reconnect attempts.
const REFRESH_INTERVAL_MS = 10 * 60 * 1000;

type ConnectInfo = { sentinelCreds: string; token: string; wsUrl: string };

async function fetchConnectInfo(): Promise<ConnectInfo> {
  const res = await fetch(`${API_URL}/api/nats/connect`, { credentials: "include" });
  if (!res.ok) throw new Error(`/api/nats/connect responded ${res.status}`);
  return res.json() as Promise<ConnectInfo>;
}

export type RealtimeHandle = {
  nc: NatsConnection;
  close: () => Promise<void>;
};

// connectRealtime fetches connect info once, opens the WS connection, and keeps refreshing the
// token in the background for as long as the handle is open. nats.ws's tokenAuthenticator
// accepts only a *synchronous* value-or-function -- it can't itself await an HTTP call when the
// library decides to (re)authenticate, so the refresh has to run on its own timer ahead of any
// actual reconnect attempt, not inside the authenticator. Reconnection failures with an
// up-to-10-minutes-stale token (never beyond the 15-minute server-side expiry) just fall back
// to nats.ws's own built-in retry; this is the documented tradeoff for "token refresh ... works"
// per apps/docs/src/content/docs/engineering/nats-design.md §10 phase 8, not a literal per-reconnect hook.
export async function connectRealtime(): Promise<RealtimeHandle> {
  let current = await fetchConnectInfo();

  const refresh = setInterval(() => {
    fetchConnectInfo()
      .then((info) => {
        current = info;
      })
      .catch((err) => {
        console.error("nats-realtime: token refresh failed, keeping the last one until it expires", err);
      });
  }, REFRESH_INTERVAL_MS);

  const nc = await wsconnect({
    servers: current.wsUrl,
    authenticator: [
      credsAuthenticator(() => new TextEncoder().encode(current.sentinelCreds)),
      tokenAuthenticator(() => current.token),
    ],
  });

  return {
    nc,
    close: async () => {
      clearInterval(refresh);
      await nc.close();
    },
  };
}

// rtSubject builds the compact chart subject apps/docs/src/content/docs/engineering/nats-design.md §2 defines. vis is "t" (team),
// "o" (org) or "p" (public); device may be "*" to watch every device on a team/org.
export function rtSubject(org: string, team: string, vis: "t" | "o" | "p", device: string): string {
  return `rt.${org}.${team}.${vis}.${device}`;
}
