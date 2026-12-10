// Fleet: the field agents' presence history (DECISIONS.md D50). Today the agents are players
// (tools/kiozc-agent, dashboards.displays) and video gateways' zctv-agent (kind "zctv", media.gateways, D74;
// only org gateways: a platform gateway has no org to file events under); pc-agent joins later.
// An agent's *current* state stays on its own row (displays.agent_state / agent_seen_at / agent_info);
// this table is what happened over time:
//   online   first heartbeat after being offline (or ever)          detail: { version }
//   offline  no heartbeat for OFFLINE_AFTER (the leader job decides:  detail: { lastSeen }
//            a dead agent can't say it died)
//   version  the agent reported a different version than before     detail: { from, to }
// Kept AGENT_EVENTS_DAYS days. No foreign key on agent_id (several kinds of agent); deleting a
// player deletes its events (routes/admin-displays.ts).
import { sql } from "drizzle-orm";
import { index, pgSchema, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { organization } from "../auth/schema";
import { jsonb } from "../jsonb";

export const fleetSchema = pgSchema("fleet");

export const AGENT_KINDS = ["kiosk", "zctv"] as const; // D83: "kiosk" was "display"
export type AgentKind = (typeof AGENT_KINDS)[number];
export const AGENT_EVENT_KINDS = ["online", "offline", "version"] as const;
export type AgentEventKind = (typeof AGENT_EVENT_KINDS)[number];

export const agentEvents = fleetSchema.table(
  "agent_events",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    agentKind: text("agent_kind").$type<AgentKind>().notNull(),
    agentId: uuid("agent_id").notNull(),
    kind: text("kind").$type<AgentEventKind>().notNull(),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
    detail: jsonb("detail").$type<Record<string, unknown>>(),
  },
  (table) => [index("agent_events_org_at_idx").on(table.organizationId, table.at), index("agent_events_agent_idx").on(table.agentKind, table.agentId, table.at)],
);

export type AgentEvent = typeof agentEvents.$inferSelect;
