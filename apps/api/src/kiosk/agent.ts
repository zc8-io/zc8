// Display agents over NATS (DECISIONS.md D34). tools/kiozc-agent runs on the PC / Raspberry Pi
// behind each TV, connects with the player's own zk1_ token (services/nats-auth RoleDisplay) and:
//   publishes  dsp.{org}.{display}.hb        every 15 s: version, uptime, CPU temperature, screen, browser
//   publishes  dspapi.{org}.{display}.state  on (re)connect: "send me my state"
//   receives   dsp.{org}.{display}.state     the answer to that, and pushes when it changes
// (The answer is a publish on the state subject, not a reply: the api user may publish there but
// not into an agent's private inbox.)
//   answers    dcmd.{org}.{display}          reload | reboot | screen_on | screen_off | screenshot | status
// A takeover (D72: every screen on one URL until cleared) is part of the state, not a command: an agent
// that restarts or reconnects mid-takeover gets it back with its state.
// The /d page in Chromium keeps rendering the playlist; the agent only does what a page can't.
import { eq, sql } from "drizzle-orm";
import { ownerDb as db } from "../db/client";
import { organization } from "../db/auth/schema";
import { players } from "../db/kiosk/schema";
import { natsAvailable, natsConnection } from "../lib/nats";
import { natsWsUrl, webUrl } from "../lib/public-url";
import { playerScreens } from "./screens";
import { heartbeatsListening, noteHeartbeat } from "../fleet/presence";
import { setting } from "../settings/store";

const hex = (uuid: string) => uuid.replaceAll("-", "");
const uuid = (h: string) => `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
const HEX32 = /^[0-9a-f]{32}$/;
const enc = new TextEncoder();
const dec = new TextDecoder();

// update (D97): the player installs the newest signed release and restarts into it (it answers when done)
export const AGENT_COMMANDS = ["reload", "reboot", "screen_on", "screen_off", "screenshot", "status", "update"] as const;
export type AgentCommand = (typeof AGENT_COMMANDS)[number];

const webOrigin = () => webUrl();

// What the agent should do: one browser window per screen, each on its monitor, at
// {playerUrl}/{screen} (D49). Kept small: each page fetches what it shows with the token itself.
async function desiredState(playerId: string) {
  const [d] = await db.select({ id: players.id, name: players.name, takeover: players.takeover }).from(players).where(eq(players.id, playerId));
  if (!d) return null;
  const list = await playerScreens(playerId);
  return {
    name: d.name,
    takeover: d.takeover ? { url: d.takeover.url } : null,
    playerUrl: `${webOrigin()}/d`,
    screens: list.map((x) => ({ id: x.id, name: x.name, col: x.col, row: x.row, monitor: x.monitor, orientation: x.orientation, rotation: x.rotation })),
    version: Date.now(),
  };
}

export async function pushPlayerState(playerId: string) {
  if (!natsAvailable()) return;
  try {
    const [d] = await db.select({ org: players.organizationId }).from(players).where(eq(players.id, playerId));
    const state = await desiredState(playerId);
    if (!d || !state) return;
    (await natsConnection()).publish(`dsp.${hex(d.org)}.${hex(playerId)}.state`, enc.encode(JSON.stringify(state)));
  } catch (err) {
    console.warn("[displays] push state failed:", (err as Error).message);
  }
}

export async function agentCommand(org: string, playerId: string, command: AgentCommand, args: Record<string, unknown> = {}) {
  if (!natsAvailable()) throw new Error("NATS isn't configured on this API (NATS_URL / NATS_API_CREDS)");
  const nc = await natsConnection();
  const timeout = command === "update" ? 10 * 60_000 : command === "screenshot" ? 20_000 : 8_000;
  try {
    const reply = await nc.request(`dcmd.${hex(org)}.${hex(playerId)}`, enc.encode(JSON.stringify({ command, args, issued_at: new Date().toISOString() })), { timeout });
    const r = JSON.parse(dec.decode(reply.data)) as { ok: boolean; error?: string; data?: Record<string, unknown> };
    if (r.ok && command === "screenshot" && typeof r.data?.jpeg === "string") {
      const shot = `data:image/jpeg;base64,${r.data.jpeg}`;
      await db.update(players).set({ screenshot: shot, screenshotAt: new Date() }).where(eq(players.id, playerId));
      return { ok: true, screenshotAt: new Date() };
    }
    return r;
  } catch (err) {
    const msg = (err as Error).message;
    return { ok: false, error: /no responders|503/i.test(msg) ? "the display's agent is offline" : /timeout/i.test(msg) ? "the agent didn't answer in time" : msg };
  }
}

let started = false;
export async function startPlayerAgentBridge() {
  if (started || !natsAvailable()) return;
  started = true;
  let nc;
  try {
    nc = await natsConnection();
  } catch (err) {
    started = false;
    return console.warn("[displays] NATS unavailable, display agents offline:", (err as Error).message);
  }
  // Heartbeats: one replica per message (queue group, D48), at most one write every 10 s per display;
  // coming online and version changes are events (src/fleet/presence.ts, D50).
  void (async () => {
    const sub = nc.subscribe("dsp.*.*.hb", { queue: "api" });
    heartbeatsListening(true);
    void sub.closed.then(() => heartbeatsListening(false));
    // While NATS is unreachable no beat arrives from anyone: restart the grace period on reconnect.
    void (async () => {
      for await (const st of nc.status()) {
        if (st.type === "disconnect") heartbeatsListening(false);
        else if (st.type === "reconnect") heartbeatsListening(true);
      }
    })();
    for await (const m of sub) {
      const [, org, display] = m.subject.split(".");
      if (!org || !display || !HEX32.test(org) || !HEX32.test(display)) continue;
      let info: Record<string, unknown>;
      try {
        info = JSON.parse(dec.decode(m.data));
      } catch {
        continue;
      }
      await noteHeartbeat(uuid(org), uuid(display), info).catch((e) => console.warn("[displays] presence:", (e as Error).message));
      await db
        .update(players)
        .set({ agentSeenAt: new Date(), agentInfo: info })
        // The subject's org must be the display's own (nats-auth already scopes it; belt and braces).
        .where(sql`${players.id} = ${uuid(display)} and ${players.organizationId} = ${uuid(org)} and (${players.agentSeenAt} is null or ${players.agentSeenAt} < now() - interval '10 seconds')`)
        .catch((e) => console.warn("[displays] heartbeat:", (e as Error).message));
    }
  })();
  // State requests: one replica answers (queue group), on the display's own state subject.
  void (async () => {
    for await (const m of nc.subscribe("dspapi.*.*.state", { queue: "api" })) {
      const [, org, display] = m.subject.split(".");
      if (!org || !display || !HEX32.test(org) || !HEX32.test(display)) continue;
      const [d] = await db.select({ org: players.organizationId }).from(players).where(eq(players.id, uuid(display)));
      if (d && hex(d.org) === org) await pushPlayerState(uuid(display));
    }
  })();
  console.log("[displays] agent bridge on NATS (dsp.*.*.hb, dspapi.*.*.state)");
}

// For GET /api/kiosk/me/agent: what the agent needs to connect.
// sentinelCreds: the zero-permission AUTH-account bearer creds every browser gets from
// GET /api/nats/connect -- presenting them is what routes a connection to services/nats-auth, where
// the zk1_ token decides the actual permissions.
export async function agentBootstrap(playerId: string, orgId: string) {
  const [o] = await db.select({ slug: organization.slug }).from(organization).where(eq(organization.id, orgId));
  const sentinelCreds = setting("nats.sentinelCreds") ?? null;
  return {
    sentinelCreds,
    display: hex(playerId),
    org: hex(orgId),
    orgSlug: o?.slug ?? null,
    natsUrl: setting("nats.displayUrl") || natsWsUrl(),
    playerUrl: `${webOrigin()}/d`,
  };
}
