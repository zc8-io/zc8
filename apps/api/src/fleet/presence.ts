// Agent presence (DECISIONS.md D50): turns heartbeats into online/offline/version events.
//   heartbeat   the bridge (src/displays/agent.ts) calls noteHeartbeat on every beat: one
//               conditional UPDATE that only matches when the agent was not online, or reports
//               another version -- then an online/version event. Otherwise it changes nothing.
//   offline     a job on the leader replica (src/jobs/leader.ts) flips agents silent for longer than
//               OFFLINE_AFTER to offline: a dead agent can't report that it died.
// Agents beat every 15 s and the bridge writes agent_seen_at at most every 10 s, so a live agent's
// agent_seen_at is under ~25 s old; OFFLINE_AFTER = 4 missed beats.
// Cross-org by nature (one bridge and one job for every org): owner pool, always filtered by the
// agent's own organization_id.
import { sql } from "drizzle-orm";
import { ownerDb } from "../db/client";
import { agentEvents } from "../db/fleet/schema";
import { registerJob } from "../jobs/leader";

export const OFFLINE_AFTER_S = 60;
const AGENT_EVENTS_DAYS = 180;

// When the heartbeat subscription started on this replica (null = not running): right after an API
// or NATS outage every agent's agent_seen_at is stale, and marking them all offline before their
// next beat arrives would be a false alarm for the whole fleet.
let listeningSince: number | null = null;
export const heartbeatsListening = (on: boolean) => {
  listeningSince = on ? Date.now() : null;
};

type Prev = { state: string | null; version: string | null };

export async function noteHeartbeat(orgId: string, playerId: string, info: Record<string, unknown>) {
  const version = typeof info.version === "string" ? info.version : null;
  const rows = (await ownerDb.execute(sql`
    with prev as (
      select id, agent_state, agent_info->>'version' as version from kiosk.players
      where id = ${playerId} and organization_id = ${orgId} for update
    )
    update kiosk.players d
       set agent_state = 'online', agent_seen_at = now(), agent_info = ${JSON.stringify(info)}::jsonb
      from prev
     where d.id = prev.id and (prev.agent_state is distinct from 'online' or prev.version is distinct from ${version})
    returning prev.agent_state as state, prev.version as version`)) as unknown as Prev[];
  const prev = rows[0];
  if (!prev) return;
  const events: (typeof agentEvents.$inferInsert)[] = [];
  const base = { organizationId: orgId, agentKind: "kiosk" as const, agentId: playerId };
  if (prev.state !== "online") events.push({ ...base, kind: "online", detail: { version } });
  if (prev.version && version && prev.version !== version) events.push({ ...base, kind: "version", detail: { from: prev.version, to: version } });
  if (events.length) await ownerDb.insert(agentEvents).values(events);
}

export async function markOffline(now = Date.now()) {
  if (listeningSince === null || now - listeningSince < 2 * OFFLINE_AFTER_S * 1000) return 0;
  const gone = (await ownerDb.execute(sql`
    update kiosk.players set agent_state = 'offline'
     where agent_state = 'online' and (agent_seen_at is null or agent_seen_at < now() - make_interval(secs => ${OFFLINE_AFTER_S}))
    returning id, organization_id, agent_seen_at`)) as unknown as { id: string; organization_id: string; agent_seen_at: string | Date | null }[];
  if (gone.length)
    await ownerDb.insert(agentEvents).values(
      gone.map((d) => ({
        organizationId: d.organization_id,
        agentKind: "kiosk" as const,
        agentId: d.id,
        kind: "offline" as const,
        detail: { lastSeen: d.agent_seen_at ? new Date(d.agent_seen_at).toISOString() : null },
      })),
    );
  return gone.length;
}

registerJob({ name: "agent-offline", everyMs: 15_000, run: async () => void (await markOffline()) });
registerJob({
  name: "agent-events-retention",
  everyMs: 6 * 3600_000,
  run: async () => void (await ownerDb.execute(sql`delete from fleet.agent_events where at < now() - make_interval(days => ${AGENT_EVENTS_DAYS})`)),
});
