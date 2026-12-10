// Video gateways (DECISIONS.md D32, revised; src/media/gateways.ts).
//
//   POST   /api/tv/agent/sync                     a gateway's zctv-agent (Bearer ztv1_...): reports its
//                                                    state, gets its paths + signing key (long-poll, ETag)
//   GET    /api/orgs/:org/tv/agents             org owners/admins: the org's gateways + the shared ones
//   POST   /api/orgs/:org/tv/agents             { name, site?, webrtcUrl, hlsUrl?, rtmpUrl?, iceServers?, weight? }
//   PATCH  /api/orgs/:org/tv/agents/:id
//   DELETE /api/orgs/:org/tv/agents/:id
//   POST   /api/orgs/:org/tv/agents/:id/token   issue/rotate the agent token (shown once); { rotateKey? }
//   POST   /api/orgs/:org/tv/agents/:id/command  { command: status|resync|restart } -> the agent, over NATS (D74)
//   POST   /api/tv/agent/readings                 a gateway's zctv-agent: what it saw on the video devices it
//                                                    watches (reachable, events) -> ingest.{org}.{device} (D71)
//   POST   /api/tv/rtmp/on-publish                nginx-rtmp's on_publish (infra/rtmp-ingest): may this
//                                                    stream key publish? 2xx yes, 403 no (D66)
//   ...    /api/platform/tv/agents[/:id[/token]]  platform admins: shared gateways (every org's, read)
import { Elysia, t } from "elysia";
import { and, eq, isNull, or } from "drizzle-orm";
import { ownerDb } from "../db/client";
import { organization } from "../db/auth/schema";
import { streams } from "../db/tv/schema";
import { tvAgents, type TvAgent, type TvAgentStatus } from "../db/tv/agents";
import { requireOrgAdmin } from "../access/org-admin";
import { requirePlatformAdmin } from "./platform";
import { acceptReadings } from "../tv/readings";
import { agentNatsBoot, zctvCommand } from "../tv/agent";
import { checkMediamtxSettings } from "../tv/mediamtx-settings";
import { agentManifest, platformSlug, releaseFile } from "../tv/releases";
import { oneOf } from "../lib/one-of";
import { assign, agentConfig, mayPublishRtmp, newAgentToken, newSigningKey, ONLINE_MS, parseAgentToken, sameHash, syncSoon, waitForChange } from "../tv/agents";

type Set = { status?: number | string };

// Gateways are read and written with the owner pool: shared rows have no org (RLS would hide them)
// and the agent endpoint has no org at all. Every query below filters explicitly.
async function cameraCounts() {
  const all = await ownerDb.select().from(tvAgents);
  const cams = await ownerDb.select({ id: streams.id, organizationId: streams.organizationId, agentId: streams.agentId }).from(streams).where(and(eq(streams.kind, "rtsp"), eq(streams.enabled, true)));
  const n = new Map<string, number>();
  for (const c of cams) {
    const g = assign(c, all);
    if (g) n.set(g, (n.get(g) ?? 0) + 1);
  }
  return n;
}

function view(g: TvAgent, counts: Map<string, number>, editable: boolean, orgSlug?: string | null) {
  const now = Date.now();
  return {
    id: g.id,
    organizationId: g.organizationId,
    org: orgSlug ?? null,
    shared: g.organizationId === null,
    name: g.name,
    site: g.site,
    webrtcUrl: g.webrtcUrl,
    hlsUrl: g.hlsUrl,
    rtmpUrl: g.rtmpUrl,
    srtUrl: g.srtUrl,
    rtspUrl: g.rtspUrl,
    weight: g.weight,
    iceServers: editable ? g.iceServers : null,
    enabled: g.enabled,
    hasToken: !!g.tokenHash,
    online: !!g.lastSeenAt && now - g.lastSeenAt.getTime() < ONLINE_MS,
    // "online"/"offline" from the agent's NATS heartbeat (D74); null = the agent has never been on NATS
    // (an older agent, or NATS blocked: it still works over HTTPS, without commands)
    agentState: g.agentState,
    publicHosts: g.publicHosts ?? [],
    // D77: MediaMTX settings set here, the agent's platform (for updates), MediaMTX log readable
    mediamtx: editable ? (g.mediamtx ?? {}) : null,
    platform: g.status?.platform ?? null,
    mediamtxLog: g.status?.mediamtxLog ?? false,
    lastSeenAt: g.lastSeenAt,
    agentVersion: g.agentVersion,
    mediamtxVersion: g.mediamtxVersion,
    status: editable ? g.status : null,
    cameras: counts.get(g.id) ?? 0,
    editable,
  };
}

// D77: allowlisted MediaMTX global settings (src/media/mediamtx-settings.ts)
const mediamtxBody = t.Optional(t.Union([t.Record(t.String(), t.Unknown()), t.Null()]));
const URL_RE = "^https?://[^\\s]+$";
const body = {
  name: t.String({ minLength: 1, maxLength: 80 }),
  site: t.Optional(t.Union([t.String({ maxLength: 120 }), t.Null()])),
  webrtcUrl: t.String({ pattern: URL_RE, maxLength: 300 }),
  hlsUrl: t.Optional(t.Union([t.String({ pattern: URL_RE, maxLength: 300 }), t.Null()])),
  // RTMP publish base for drones (D54): rtmp://host:1935
  rtmpUrl: t.Optional(t.Union([t.String({ pattern: "^rtmps?://[^\\s/]+/?$", maxLength: 300 }), t.Null()])),
  // SRT in/out (D78): srt://host:8890
  srtUrl: t.Optional(t.Union([t.String({ pattern: "^srt://[^\\s/?]+$", maxLength: 300 }), t.Null()])),
  rtspUrl: t.Optional(t.Union([t.String({ pattern: "^rtsps?://[^\\s/?@]+$", maxLength: 300 }), t.Null()])),
  iceServers: t.Optional(t.Union([t.Array(t.Object({ urls: t.Union([t.String(), t.Array(t.String())]), username: t.Optional(t.String()), credential: t.Optional(t.String()) }), { maxItems: 8 }), t.Null()])),
  enabled: t.Optional(t.Boolean()),
  // share of the automatic cameras vs the pool's other gateways (gateways.ts assign)
  weight: t.Optional(t.Integer({ minimum: 1, maximum: 100 })),
  // where viewers' WebRTC media reaches this gateway: IPs or DNS names (MediaMTX webrtcAdditionalHosts,
  // set by the agent, D74); empty = the machine's own MediaMTX setting
  mediamtx: mediamtxBody,
  publicHosts: t.Optional(t.Union([t.Array(t.String({ minLength: 1, maxLength: 253, pattern: "^[A-Za-z0-9.:\\-\\[\\]]+$" }), { maxItems: 16 }), t.Null()])),
};
const hostsOf = (h: string[] | null | undefined) => (h?.length ? [...new Set(h.map((x) => x.trim().toLowerCase()).filter(Boolean))] : null);
const patchBody = t.Partial(t.Object(body));

// Shared CRUD for both scopes: `orgId` = the org's own gateways; null = shared (platform) ones.
function crud(prefix: string, guard: (request: Request, set: Set, params: Record<string, string>) => Promise<{ orgId: string | null } | { error: string }>) {
  const scoped = (orgId: string | null, id: string) => and(eq(tvAgents.id, id), orgId ? eq(tvAgents.organizationId, orgId) : isNull(tvAgents.organizationId));
  return new Elysia()
    .post(
      prefix,
      async ({ request, set, params, body: b }) => {
        const ctx = await guard(request, set, params as Record<string, string>);
        if ("error" in ctx) return ctx;
        const mtx = b.mediamtx ? checkMediamtxSettings(b.mediamtx) : { ok: null };
        if ("error" in mtx) {
          set.status = 400;
          return { error: mtx.error };
        }
        const [g] = await ownerDb
          .insert(tvAgents)
          .values({ organizationId: ctx.orgId, name: b.name.trim(), site: b.site?.trim() || null, webrtcUrl: b.webrtcUrl, hlsUrl: b.hlsUrl || null, rtmpUrl: b.rtmpUrl?.replace(/\/$/, "") || null, srtUrl: b.srtUrl || null, rtspUrl: b.rtspUrl?.replace(/\/$/, "") || null, iceServers: b.iceServers ?? null, enabled: b.enabled ?? true, weight: b.weight ?? 1, publicHosts: hostsOf(b.publicHosts), mediamtx: mtx.ok && Object.keys(mtx.ok).length ? mtx.ok : null, signingKeyEnc: newSigningKey() })
          .returning();
        const tok = newAgentToken(g!.id);
        await ownerDb.update(tvAgents).set({ tokenHash: tok.hash }).where(eq(tvAgents.id, g!.id));
        syncSoon();
        set.status = 201;
        return { gateway: view({ ...g!, tokenHash: tok.hash }, new Map(), true), token: tok.token };
      },
      { body: t.Object(body) },
    )
    .patch(
      `${prefix}/:id`,
      async ({ request, set, params, body: b }) => {
        const ctx = await guard(request, set, params as Record<string, string>);
        if ("error" in ctx) return ctx;
        const patch: Partial<TvAgent> = {};
        if (b.name !== undefined) patch.name = b.name.trim();
        if (b.site !== undefined) patch.site = b.site?.trim() || null;
        if (b.webrtcUrl !== undefined) patch.webrtcUrl = b.webrtcUrl;
        if (b.hlsUrl !== undefined) patch.hlsUrl = b.hlsUrl || null;
        if (b.rtmpUrl !== undefined) patch.rtmpUrl = b.rtmpUrl?.replace(/\/$/, "") || null;
        if (b.srtUrl !== undefined) patch.srtUrl = b.srtUrl || null;
        if (b.rtspUrl !== undefined) patch.rtspUrl = b.rtspUrl?.replace(/\/$/, "") || null;
        if (b.iceServers !== undefined) patch.iceServers = b.iceServers;
        if (b.enabled !== undefined) patch.enabled = b.enabled;
        if (b.weight !== undefined) patch.weight = b.weight;
        if (b.publicHosts !== undefined) patch.publicHosts = hostsOf(b.publicHosts);
        if (b.mediamtx !== undefined) {
          const mtx = b.mediamtx ? checkMediamtxSettings(b.mediamtx) : { ok: {} };
          if ("error" in mtx) {
            set.status = 400;
            return { error: mtx.error };
          }
          patch.mediamtx = Object.keys(mtx.ok).length ? mtx.ok : null;
        }
        const [g] = await ownerDb.update(tvAgents).set(patch).where(scoped(ctx.orgId, (params as { id: string }).id)).returning();
        if (!g) {
          set.status = 404;
          return { error: "not found" };
        }
        syncSoon();
        return { gateway: view(g, await cameraCounts(), true) };
      },
      { body: patchBody },
    )
    .delete(`${prefix}/:id`, async ({ request, set, params }) => {
      const ctx = await guard(request, set, params as Record<string, string>);
      if ("error" in ctx) return ctx;
      const [g] = await ownerDb.delete(tvAgents).where(scoped(ctx.orgId, (params as { id: string }).id)).returning({ id: tvAgents.id });
      if (!g) {
        set.status = 404;
        return { error: "not found" };
      }
      syncSoon(); // its cameras move to another gateway (automatic) or stop (pinned -> unpinned: set null)
      return { ok: true };
    })
    .post(
      `${prefix}/:id/token`,
      async ({ request, set, params, body: b }) => {
        const ctx = await guard(request, set, params as Record<string, string>);
        if ("error" in ctx) return ctx;
        const id = (params as { id: string }).id;
        const tok = newAgentToken(id);
        const [g] = await ownerDb
          .update(tvAgents)
          .set({ tokenHash: tok.hash, ...(b?.rotateKey ? { signingKeyEnc: newSigningKey() } : {}) })
          .where(scoped(ctx.orgId, id))
          .returning({ id: tvAgents.id });
        if (!g) {
          set.status = 404;
          return { error: "not found" };
        }
        syncSoon();
        return { token: tok.token };
      },
      { body: t.Optional(t.Object({ rotateKey: t.Optional(t.Boolean()) })) },
    )
    // The agent over NATS (D74): status (what MediaMTX serves now), resync (fetch config again), restart
    // (the agent exits; its container/service manager starts it again).
    .post(
      `${prefix}/:id/command`,
      async ({ request, set, params, body: b }) => {
        const ctx = await guard(request, set, params as Record<string, string>);
        if ("error" in ctx) return ctx;
        const [g] = await ownerDb.select({ id: tvAgents.id, status: tvAgents.status, agentVersion: tvAgents.agentVersion }).from(tvAgents).where(scoped(ctx.orgId, (params as { id: string }).id));
        if (!g) {
          set.status = 404;
          return { error: "not found" };
        }
        let args: Record<string, unknown> = {};
        let timeout = 10_000;
        if (b.command === "logs") args = { source: b.source ?? "agent", lines: b.lines ?? 300, filter: b.filter ?? "" };
        if (b.command === "update") {
          // D77: the release file for the agent's platform, from the manifest (Settings > media.agentManifestUrl)
          const platform = g.status?.platform;
          const f = platform ? await releaseFile(platform) : null;
          if (!f) {
            set.status = 409;
            return { ok: false, error: platform ? `no release for ${platform} (Settings: media.agentManifestUrl)` : "the agent hasn't reported its platform yet (zctv-agent 0.5.0+)" };
          }
          args = { version: f.version, sha256: f.sha256, path: `/api/tv/agent/download/${f.version}/${platformSlug(platform!)}` };
          timeout = 6 * 60_000;
        }
        const r = await zctvCommand(g.id, b.command, args, timeout);
        if (!r.ok) set.status = r.code === "offline" ? 409 : r.code === "current" || r.code === "unavailable" ? 409 : 502;
        return r;
      },
      {
        body: t.Object({
          command: oneOf(["status", "resync", "restart", "logs", "update"] as const),
          // logs (D77): agent | mediamtx, how many lines, only lines containing
          source: t.Optional(oneOf(["agent", "mediamtx"] as const)),
          lines: t.Optional(t.Integer({ minimum: 1, maximum: 1000 })),
          filter: t.Optional(t.String({ maxLength: 80 })),
        }),
        detail: { summary: "Send a command to a ZCTV agent (NATS): status, resync, restart, logs, update", tags: ["media"] },
      },
    );
}

const orgGuard = async (request: Request, set: Set, params: Record<string, string>) => {
  const ctx = await requireOrgAdmin(request, set, params.org!);
  if ("error" in ctx) return { error: ctx.error as string };
  return { orgId: ctx.org.id };
};
const platformGuard = async (request: Request, set: Set) => {
  const ctx = await requirePlatformAdmin(request, set);
  if ("error" in ctx) return { error: ctx.error as string };
  return { orgId: null };
};

// The endpoints machines call -- nginx-rtmp's on_publish and the zctv-agent's sync/readings -- under
// /api/tv (D75).
const machineRoutes = (prefix: string) =>
  new Elysia()
  // nginx-rtmp (infra/rtmp-ingest) asks before accepting a stream; it sends a form with app, name and
  // the publish URL's query arguments (DJI Pilot 2's token). No credentials of its own: the stream key
  // or token is the credential, checked like MediaMTX's own publish check (src/media/gateways.ts).
  .post(
    `${prefix}/rtmp/on-publish`,
    async ({ request, set }) => {
      const form = await request.formData().catch(() => null);
      const app = String(form?.get("app") ?? "");
      const name = String(form?.get("name") ?? "");
      const token = form?.get("token");
      const ok = app === "pub" && (await mayPublishRtmp(name, typeof token === "string" ? token : undefined));
      if (!ok) console.warn(`[media] rtmp publish refused: app=${app} name=${name.replace(/-[0-9a-f]{32}$/, "-<key>")}`);
      set.status = ok ? 200 : 403;
      return ok ? "ok" : "forbidden";
    },
    { detail: { summary: "nginx-rtmp on_publish: may this stream key publish?", tags: ["media"] } },
  )
  .post(
    `${prefix}/agent/sync`,
    async ({ request, set, body: b }) => {
      const parsed = parseAgentToken((request.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, ""));
      const [g] = parsed ? await ownerDb.select().from(tvAgents).where(eq(tvAgents.id, parsed.agentId)) : [];
      if (!g || !g.tokenHash || !parsed || !sameHash(g.tokenHash, parsed.secretHash)) {
        set.status = 401;
        return { error: "bad gateway token" };
      }
      const status: TvAgentStatus = { paths: b.paths?.slice(0, 2000) ?? undefined, error: b.error ?? null };
      await ownerDb.update(tvAgents).set({ lastSeenAt: new Date(), agentVersion: b.agentVersion?.slice(0, 40) ?? null, mediamtxVersion: b.mediamtxVersion?.slice(0, 40) ?? null, status }).where(eq(tvAgents.id, g.id));
      if (!g.enabled) return { gatewayId: g.id, enabled: false, etag: "disabled", signingKey: null, paths: [] };
      let cfg = await agentConfig(g);
      // Long-poll: same config as the agent has -> wait (up to `wait` s) for a change, then answer.
      const wait = Math.min(Math.max(b.wait ?? 0, 0), 30) * 1000;
      if (b.etag && b.etag === cfg.etag && wait > 0) {
        await waitForChange(wait);
        const [fresh] = await ownerDb.select().from(tvAgents).where(eq(tvAgents.id, g.id));
        if (!fresh) {
          set.status = 401;
          return { error: "gateway removed" };
        }
        cfg = await agentConfig(fresh);
      }
      if (b.etag && b.etag === cfg.etag) {
        set.status = 304;
        return;
      }
      // first answer of a session (no etag yet) or a short poll: how to reach NATS (D74), where config
      // is pushed, heartbeats go and commands come from
      return { enabled: true, ...cfg, nats: agentNatsBoot() };
    },
    {
      body: t.Object({
        etag: t.Optional(t.String({ maxLength: 64 })),
        wait: t.Optional(t.Number()),
        agentVersion: t.Optional(t.String()),
        mediamtxVersion: t.Optional(t.String()),
        error: t.Optional(t.Nullable(t.String({ maxLength: 500 }))),
        // older agents send null when MediaMTX answered nothing yet
        paths: t.Optional(t.Nullable(t.Array(t.Object({ name: t.String(), ready: t.Boolean(), readers: t.Number() })))),
      }),
      detail: { summary: "zctv-agent sync (config + heartbeat)", tags: ["media"] },
    },
  )
  .post(
    `${prefix}/agent/readings`,
    async ({ request, set, body: b }) => {
      const parsed = parseAgentToken((request.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, ""));
      const [g] = parsed ? await ownerDb.select().from(tvAgents).where(eq(tvAgents.id, parsed.agentId)) : [];
      if (!g || !g.tokenHash || !parsed || !sameHash(g.tokenHash, parsed.secretHash) || !g.enabled) {
        set.status = 401;
        return { error: "bad gateway token" };
      }
      return acceptReadings(g, b.items);
    },
    {
      body: t.Object({
        items: t.Array(t.Object({ device: t.String({ format: "uuid" }), at: t.Optional(t.String({ format: "date-time" })), data: t.Record(t.String(), t.Unknown()) }), { maxItems: 500 }),
      }),
      detail: { summary: "A gateway agent's readings of its video devices (reachable, events)", tags: ["media"] },
    },
  )
    // D77: a release file for a remote update, proxied (the agent's own token; only the manifest's version)
    .get(
      `${prefix}/agent/download/:version/:platform`,
      async ({ request, set, params }) => {
        const parsed = parseAgentToken((request.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, ""));
        const [g] = parsed ? await ownerDb.select().from(tvAgents).where(eq(tvAgents.id, parsed.agentId)) : [];
        if (!g || !g.tokenHash || !parsed || !sameHash(g.tokenHash, parsed.secretHash) || !g.enabled) {
          set.status = 401;
          return { error: "bad gateway token" };
        }
        const f = await releaseFile(params.platform.replace("-", "/"));
        if (!f || f.version !== params.version) {
          set.status = 404;
          return { error: "no such release" };
        }
        const res = await fetch(f.url, { signal: AbortSignal.timeout(5 * 60_000) });
        if (!res.ok || !res.body) {
          set.status = 502;
          return { error: `release file: ${res.status}` };
        }
        return new Response(res.body, { headers: { "content-type": "application/octet-stream" } });
      },
      { params: t.Object({ version: t.String({ pattern: "^\\d+\\.\\d+\\.\\d+$" }), platform: t.String({ pattern: "^[a-z0-9]+-[a-z0-9]+$" }) }), detail: { summary: "A zctv-agent release file (remote update)", tags: ["media"] } },
    );

export const tvAgentRoutes = new Elysia()
  .use(machineRoutes("/api/tv"))
  .get("/api/orgs/:org/tv/agents", async ({ request, set, params }) => {
    const ctx = await requireOrgAdmin(request, set, params.org);
    if ("error" in ctx) return ctx;
    const rows = await ownerDb.select().from(tvAgents).where(or(eq(tvAgents.organizationId, ctx.org.id), isNull(tvAgents.organizationId))).orderBy(tvAgents.name);
    const counts = await cameraCounts();
    return { agents: rows.map((g) => view(g, counts, g.organizationId === ctx.org.id)), latestAgentVersion: (await agentManifest())?.version ?? null };
  })
  .use(crud("/api/orgs/:org/tv/agents", orgGuard))
  .get("/api/platform/tv/agents", async ({ request, set }) => {
    const ctx = await requirePlatformAdmin(request, set);
    if ("error" in ctx) return ctx;
    const rows = await ownerDb.select({ g: tvAgents, slug: organization.slug }).from(tvAgents).leftJoin(organization, eq(organization.id, tvAgents.organizationId)).orderBy(tvAgents.name);
    const counts = await cameraCounts();
    return { agents: rows.map((r) => view(r.g, counts, r.g.organizationId === null, r.slug)), latestAgentVersion: (await agentManifest())?.version ?? null };
  })
  .use(crud("/api/platform/tv/agents", platformGuard));
