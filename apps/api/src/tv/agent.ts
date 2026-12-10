// zctv-agent over NATS (DECISIONS.md D74), the video gateways' side of what src/displays/agent.ts is for
// TVs. services/zctv-agent signs in with its gateway token (ztv1_, services/nats-auth RoleZctv) and:
//   publishes  zctvapi.{gw}.config  on (re)connect: "send me my config"
//   receives   zctv.{gw}.config     the answer (a publish, not a reply), and a push on every change
//   publishes  zctv.{gw}.hb         every 15 s: version, MediaMTX version, uptime, paths, last error
//   publishes  zctv.{gw}.rd         camera readings -> ingest (src/media/readings.ts)
//   answers    zcmd.{gw}            status | resync | restart | probe | discover
// {gw} = the gateway id as 32 hex. The HTTPS endpoints (routes/media.ts) stay as the agent's fallback, and
// its first sync answer carries how to reach NATS (agentNatsBoot).
// Presence: heartbeats set tv.agents.agent_state online; the leader job sets it offline after
// OFFLINE_AFTER_S of silence; org gateways' changes are fleet.agent_events (kind "zctv", D50).
import { and, eq, sql } from "drizzle-orm";
import { ownerDb as db } from "../db/client";
import { tvAgents, type TvAgent, type TvAgentStatus } from "../db/tv/agents";
import { agentEvents } from "../db/fleet/schema";
import { natsAvailable, natsConnection } from "../lib/nats";
import { natsWsUrl } from "../lib/public-url";
import { setting } from "../settings/store";
import { registerJob } from "../jobs/leader";
import { OFFLINE_AFTER_S } from "../fleet/presence";
import { agentConfig } from "./agents";
import { acceptReadings, type ReadingItem } from "./readings";

const hex = (uuid: string) => uuid.replaceAll("-", "");
const uuid = (h: string) => `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
const HEX32 = /^[0-9a-f]{32}$/;
const enc = new TextEncoder();
const dec = new TextDecoder();

export const ZCTV_COMMANDS = ["status", "resync", "restart", "probe", "discover", "logs", "update"] as const;
export type ZctvCommand = (typeof ZCTV_COMMANDS)[number];

// What the agent needs to reach NATS: the address remote agents use (same as TV players') and the
// zero-permission sentinel creds that route the connection to nats-auth. null = NATS not set up here.
export function agentNatsBoot() {
  const sentinelCreds = setting("nats.sentinelCreds");
  if (!natsAvailable() || !sentinelCreds) return null;
  return { url: setting("nats.displayUrl") || natsWsUrl(), sentinelCreds };
}

async function configMessage(g: TvAgent) {
  if (!g.enabled) return { gatewayId: g.id, enabled: false, etag: "disabled", signingKey: null, paths: [], watch: [], publicHosts: [], mediamtx: {} };
  return { enabled: true, ...(await agentConfig(g)) };
}

export async function pushAgentConfig(agentId: string) {
  if (!natsAvailable()) return;
  try {
    const [g] = await db.select().from(tvAgents).where(eq(tvAgents.id, agentId));
    if (!g || !g.tokenHash) return;
    (await natsConnection()).publish(`zctv.${hex(g.id)}.config`, enc.encode(JSON.stringify(await configMessage(g))));
  } catch (err) {
    console.warn("[zctv] push config failed:", (err as Error).message);
  }
}

// Every gateway with an agent token (syncSoon: a camera or gateway changed). An agent that isn't on NATS
// simply gets nothing; its HTTPS long-poll is woken by the replica bus as before.
export async function pushAllAgentConfigs() {
  if (!natsAvailable()) return;
  const rows = await db.select({ id: tvAgents.id }).from(tvAgents).where(sql`${tvAgents.tokenHash} is not null`);
  for (const r of rows) await pushAgentConfig(r.id);
}

export async function zctvCommand(agentId: string, command: ZctvCommand, args: Record<string, unknown> = {}, timeoutMs = 10_000): Promise<{ ok: boolean; error?: string; code?: string; data?: unknown }> {
  if (!natsAvailable()) return { ok: false, error: "NATS isn't configured on this API", code: "offline" };
  try {
    const nc = await natsConnection();
    const reply = await nc.request(`zcmd.${hex(agentId)}`, enc.encode(JSON.stringify({ command, args, issued_at: new Date().toISOString() })), { timeout: timeoutMs });
    return JSON.parse(dec.decode(reply.data));
  } catch (err) {
    const msg = (err as Error).message;
    if (/no responders|503/i.test(msg)) return { ok: false, error: "the gateway's agent isn't connected to NATS", code: "offline" };
    if (/timeout/i.test(msg)) return { ok: false, error: "the gateway's agent didn't answer in time", code: "timeout" };
    return { ok: false, error: msg };
  }
}

type Beat = { version?: string; mediamtxVersion?: string; error?: string | null; paths?: TvAgentStatus["paths"]; platform?: string; mediamtxLog?: boolean };

async function noteAgentHeartbeat(agentId: string, beat: Beat) {
  const version = typeof beat.version === "string" ? beat.version.slice(0, 40) : null;
  const status: TvAgentStatus = {
    paths: Array.isArray(beat.paths) ? beat.paths.slice(0, 2000) : undefined,
    error: typeof beat.error === "string" ? beat.error.slice(0, 500) : null,
    platform: typeof beat.platform === "string" && /^[a-z0-9]+\/[a-z0-9]+$/.test(beat.platform) ? beat.platform : undefined,
    mediamtxLog: beat.mediamtxLog === true,
  };
  // previous state/version in the same statement, so "came online" / "new version" are decided once
  const rows = (await db.execute(sql`
    with prev as (select id, organization_id, agent_state, agent_version from tv.agents where id = ${agentId} for update)
    update tv.agents g
       set agent_state = 'online', last_seen_at = now(), agent_version = ${version},
           mediamtx_version = ${typeof beat.mediamtxVersion === "string" ? beat.mediamtxVersion.slice(0, 40) : null},
           status = ${JSON.stringify(status)}::jsonb
      from prev where g.id = prev.id
    returning prev.organization_id as org, prev.agent_state as state, prev.agent_version as version`)) as unknown as { org: string | null; state: string | null; version: string | null }[];
  const prev = rows[0];
  if (!prev?.org) return; // unknown, or a platform gateway (no org to file events under)
  const base = { organizationId: prev.org, agentKind: "zctv" as const, agentId: agentId };
  const events: (typeof agentEvents.$inferInsert)[] = [];
  if (prev.state !== "online") events.push({ ...base, kind: "online", detail: { version } });
  if (prev.version && version && prev.version !== version) events.push({ ...base, kind: "version", detail: { from: prev.version, to: version } });
  if (events.length) await db.insert(agentEvents).values(events);
}

let listeningSince: number | null = null;

export async function markAgentsOffline(now = Date.now()) {
  // right after an API/NATS outage nobody's beat has arrived yet: don't call the whole fleet offline
  if (listeningSince === null || now - listeningSince < 2 * OFFLINE_AFTER_S * 1000) return 0;
  const gone = (await db.execute(sql`
    update tv.agents set agent_state = 'offline'
     where agent_state = 'online' and (last_seen_at is null or last_seen_at < now() - make_interval(secs => ${OFFLINE_AFTER_S}))
    returning id, organization_id, last_seen_at`)) as unknown as { id: string; organization_id: string | null; last_seen_at: string | Date | null }[];
  const withOrg = gone.filter((g) => g.organization_id);
  if (withOrg.length)
    await db.insert(agentEvents).values(
      withOrg.map((g) => ({ organizationId: g.organization_id!, agentKind: "zctv" as const, agentId: g.id, kind: "offline" as const, detail: { lastSeen: g.last_seen_at ? new Date(g.last_seen_at).toISOString() : null } })),
    );
  return gone.length;
}
registerJob({ name: "zctv-offline", everyMs: 15_000, run: async () => void (await markAgentsOffline()) });

async function gatewayFor(subject: string) {
  const gw = subject.split(".")[1];
  if (!gw || !HEX32.test(gw)) return null;
  const [g] = await db.select().from(tvAgents).where(and(eq(tvAgents.id, uuid(gw)), sql`${tvAgents.tokenHash} is not null`));
  return g ?? null;
}

let started = false;
export async function startZctvBridge() {
  if (started || !natsAvailable()) return;
  started = true;
  let nc;
  try {
    nc = await natsConnection();
  } catch (err) {
    started = false;
    return console.warn("[zctv] NATS unavailable, gateway agents use HTTPS only:", (err as Error).message);
  }
  // Heartbeats (one replica per message: queue group, D48), at most one write every 10 s per gateway.
  const lastWrite = new Map<string, number>();
  void (async () => {
    const sub = nc.subscribe("zctv.*.hb", { queue: "api" });
    listeningSince = Date.now();
    void sub.closed.then(() => (listeningSince = null));
    void (async () => {
      for await (const st of nc.status()) {
        if (st.type === "disconnect") listeningSince = null;
        else if (st.type === "reconnect") listeningSince = Date.now();
      }
    })();
    for await (const m of sub) {
      const gw = m.subject.split(".")[1] ?? "";
      if (!HEX32.test(gw) || Date.now() - (lastWrite.get(gw) ?? 0) < 10_000) continue;
      lastWrite.set(gw, Date.now());
      try {
        await noteAgentHeartbeat(uuid(gw), JSON.parse(dec.decode(m.data)) as Beat);
      } catch (e) {
        console.warn("[zctv] heartbeat:", (e as Error).message);
      }
    }
  })();
  // Config requests: one replica answers on the gateway's own config subject.
  void (async () => {
    for await (const m of nc.subscribe("zctvapi.*.config", { queue: "api" })) {
      const g = await gatewayFor(m.subject).catch(() => null);
      if (g) await pushAgentConfig(g.id);
    }
  })();
  // Readings -> ingest (only the devices this gateway watches; acceptReadings checks).
  void (async () => {
    for await (const m of nc.subscribe("zctv.*.rd", { queue: "api" })) {
      try {
        const g = await gatewayFor(m.subject);
        if (!g || !g.enabled) continue;
        const body = JSON.parse(dec.decode(m.data)) as { items?: ReadingItem[] };
        if (Array.isArray(body.items)) await acceptReadings(g, body.items);
      } catch (e) {
        console.warn("[zctv] readings:", (e as Error).message);
      }
    }
  })();
  console.log("[zctv] gateway agent bridge on NATS (zctv.*.hb, zctv.*.rd, zctvapi.*.config)");
}
