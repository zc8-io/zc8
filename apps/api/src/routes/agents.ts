// Agents (D83): our software running on hosts the org controls, dialing out to the platform -- TV agents
// (zctv-agent next to MediaMTX), kiosk players (kiozc-agent), lab PCs (pc-agent). Not devices: a device
// produces data about the world (it lives in Devices); an agent does work for the platform and may bring
// devices in (a TV agent reads cameras). One list for Administration > Agents; each kind is still managed
// where it belongs (TV agents on that page, players in Kiosk, PCs in Smart Buildings).
//
//   GET /api/orgs/:org/agents   org owners/admins: every agent, its state, version and last contact
import { Elysia, t } from "elysia";
import { and, asc, eq, isNull, or } from "drizzle-orm";
import { ownerDb } from "../db/client";
import { players } from "../db/kiosk/schema";
import { tvAgents } from "../db/tv/agents";
import { computers } from "../db/buildings/schema";
import { requireOrgAdmin } from "../access/org-admin";
import { ONLINE_MS } from "../tv/agents";

export type AgentKind = "tv" | "kiosk" | "pc";
type Row = { kind: AgentKind; id: string; name: string; state: "online" | "offline" | "never" | "disabled"; version: string | null; seenAt: Date | null; shared: boolean; detail: string | null };

const PC_ONLINE_MS = 15 * 60_000; // pc-agent reports every few minutes

export const agentRoutes = new Elysia().get(
  "/api/orgs/:org/agents",
  async ({ request, set, params }) => {
    const ctx = await requireOrgAdmin(request, set, params.org);
    if ("error" in ctx) return ctx;
    const orgId = ctx.org.id;
    const now = Date.now();
    // owner pool + explicit org filters: shared TV agents have no org (RLS would hide them)
    const [tv, kiosk, pcs] = await Promise.all([
      ownerDb
        .select()
        .from(tvAgents)
        .where(or(eq(tvAgents.organizationId, orgId), isNull(tvAgents.organizationId)))
        .orderBy(asc(tvAgents.name)),
      ownerDb.select().from(players).where(eq(players.organizationId, orgId)).orderBy(asc(players.name)),
      ownerDb.select().from(computers).where(and(eq(computers.organizationId, orgId))).orderBy(asc(computers.name)),
    ]);
    const seen = (at: Date | null, window: number): Row["state"] => (!at ? "never" : now - at.getTime() < window ? "online" : "offline");
    const rows: Row[] = [
      ...tv.map((g) => ({
        kind: "tv" as const,
        id: g.id,
        name: g.name,
        state: !g.enabled ? ("disabled" as const) : seen(g.lastSeenAt, ONLINE_MS),
        version: g.agentVersion,
        seenAt: g.lastSeenAt,
        shared: g.organizationId === null,
        detail: g.site,
      })),
      ...kiosk.map((p) => ({
        kind: "kiosk" as const,
        id: p.id,
        name: p.name,
        state: !p.agentSeenAt ? ("never" as const) : p.agentState === "online" ? ("online" as const) : ("offline" as const),
        version: typeof p.agentInfo?.version === "string" ? (p.agentInfo.version as string) : null,
        seenAt: p.agentSeenAt,
        shared: false,
        detail: null,
      })),
      ...pcs.map((c) => ({ kind: "pc" as const, id: c.id, name: c.name, state: seen(c.seenAt, PC_ONLINE_MS), version: null, seenAt: c.seenAt, shared: false, detail: c.hostname ?? c.os })),
    ];
    return {
      agents: rows,
      counts: Object.fromEntries((["tv", "kiosk", "pc"] as const).map((k) => [k, { total: rows.filter((r) => r.kind === k).length, online: rows.filter((r) => r.kind === k && r.state === "online").length }])),
    };
  },
  { params: t.Object({ org: t.String() }), detail: { summary: "Every agent of the org (TV agents, kiosk players, lab PCs)", tags: ["agents"] } },
);
