// Video gateways (DECISIONS.md D32, revised; D74: the agent is zctv-agent, on NATS): MediaMTX instances that pull RTSP cameras and serve them
// to browsers as WebRTC (WHEP) / LL-HLS. Each gateway is one MediaMTX + its zctv-agent sidecar
// (services/zctv-agent), wherever it runs -- the docker-compose stack, a host machine on a campus
// LAN next to the cameras, or a pod in Kubernetes. The agent only ever dials out: it fetches its
// camera paths from apps/api (POST /api/tv/agent/sync) and answers MediaMTX's auth hook locally,
// with this gateway's signing key -- so apps/api never needs to reach the gateway, and a gateway
// behind NAT works the same as one in the cluster.
//
// organization_id null = a platform gateway, shared by every org (managed in the platform console);
// set = that org's own (managed in its admin console). A camera uses its pinned gateway, else one of
// its org's own, else a shared one (src/media/gateways.ts).
import { sql } from "drizzle-orm";
import { boolean, index, integer, pgSchema, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { organization } from "../auth/schema";
import { jsonb } from "../jsonb";

// D75: tv.agents (was media.gateways) -- one row per zctv-agent + its MediaMTX. TS name `gateways` predates it.
export const tvAgentsSchema = pgSchema("tv");

// platform/mediamtxLog: from the agent's heartbeat (D77: which release file fits; MediaMTX log readable)
export type TvAgentStatus = { paths?: { name: string; ready: boolean; readers: number }[]; error?: string | null; platform?: string; mediamtxLog?: boolean };

export const tvAgents = tvAgentsSchema.table(
  "agents",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id").references(() => organization.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    // Where it runs ("Campus SCS - rack H", "k8s zc8-prod") -- for people.
    site: text("site"),
    // What browsers reach: MediaMTX's WebRTC (WHEP) and HLS listeners, or the edge in front of them.
    webrtcUrl: text("webrtc_url").notNull(),
    hlsUrl: text("hls_url"),
    // What pushers reach for RTMP publish (DJI Pilot 2's live video, D54), e.g. rtmp://10.0.0.5:1935;
    // null = this gateway takes no drone video.
    rtmpUrl: text("rtmp_url"),
    // What SRT senders/readers reach (D78), e.g. srt://203.0.113.10:8890; null = this agent takes no SRT.
    srtUrl: text("srt_url"),
    // What RTSP readers reach (D90: Python / AI detection), e.g. rtsp://10.0.0.5:8554 or rtsps://...:8322; null = none.
    rtspUrl: text("rtsp_url"),
    // RTCIceServer[] for viewers (STUN/TURN); null = MEDIA_ICE_SERVERS.
    iceServers: jsonb<unknown[]>("ice_servers"),
    // Addresses (IP or DNS) viewers' WebRTC media reaches this gateway on -- MediaMTX's
    // webrtcAdditionalHosts, applied by the agent (D74). null/empty = MediaMTX's own setting.
    publicHosts: text("public_hosts").array(),
    // MediaMTX global settings for this agent (D77; allowlisted, src/media/mediamtx-settings.ts); null = none
    mediamtx: jsonb<Record<string, unknown>>("mediamtx"),
    enabled: boolean("enabled").notNull().default(true),
    // Share of the automatic cameras relative to the pool's other gateways (1-100; 2 = twice as many as a
    // 1): a gateway with more CPU/network gets a bigger weight (weighted rendezvous hashing, gateways.ts).
    weight: integer("weight").notNull().default(1),
    // The agent's credential: ztv1_{id 32 hex}_{secret}; sha256(secret), shown once when issued.
    tokenHash: text("token_hash"),
    // HMAC key (encrypted, src/lib/secrets) that signs this gateway's play tokens; the agent gets it
    // with its config and checks viewers' tokens with it.
    signingKeyEnc: text("signing_key_enc").notNull(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    agentVersion: text("agent_version"),
    mediamtxVersion: text("mediamtx_version"),
    status: jsonb<TvAgentStatus>("status"),
    // online/offline from the agent's NATS heartbeat (D74; src/media/agent.ts). null = never on NATS.
    agentState: text("agent_state").$type<"online" | "offline">(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("media_gateways_org_idx").on(t.organizationId)],
);

export type TvAgent = typeof tvAgents.$inferSelect;
