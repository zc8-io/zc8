// OpenProject -> zc8 mirror (DECISIONS.md D63). Every 5 minutes (leader job) per enabled connection:
//   projects       all the token sees (or the configured identifiers)
//   work packages  changed since the cursor (newest updatedAt seen), every status; their zc8 links
//                  ("zc8:device:{uuid}" ... in the description or the link custom field) -> task_links
//   deletions      the ids OpenProject still has are listed (ids only) and the rest dropped
// The mirror is a cache: dropping it loses nothing, the next sync rebuilds it from OpenProject.
// Deliberate cross-org writes (ownerDb): a platform job, each row stamped with its connection's org.
import { and, eq, notInArray } from "drizzle-orm";
import { ownerDb as db } from "../db/client";
import { pmConnections, pmProjects, pmTaskLinks, pmTasks } from "../db/pm/schema";
import { decryptSecret } from "../lib/secrets";
import { registerJob } from "../jobs/leader";
import { linkId, linkTitle, linksIn, op, opAll, rawText, type OpConn } from "./openproject";

type Conn = typeof pmConnections.$inferSelect;
const FILTERS = (f: object[]) => JSON.stringify(f);

export const connOf = (c: Conn): OpConn => ({ baseUrl: c.baseUrl, token: decryptSecret(c.apiTokenEnc) });

export async function syncConnection(c: Conn) {
  const conn = connOf(c);
  const started = new Date();
  try {
    // Projects.
    const projects = (await opAll(conn, "/projects")).filter((p) => !c.projects.length || c.projects.includes(String(p.identifier)));
    for (const p of projects) {
      const v = { organizationId: c.organizationId, connectionId: c.id, externalId: Number(p.id), identifier: String(p.identifier), name: String(p.name), active: p.active !== false, syncedAt: started };
      await db.insert(pmProjects).values(v).onConflictDoUpdate({ target: [pmProjects.connectionId, pmProjects.externalId], set: v });
    }
    const projectIds = projects.map((p) => Number(p.id));
    if (projectIds.length) await db.delete(pmProjects).where(and(eq(pmProjects.connectionId, c.id), notInArray(pmProjects.externalId, projectIds)));
    else await db.delete(pmProjects).where(eq(pmProjects.connectionId, c.id));

    // Which statuses close a work package.
    const closed = new Set((await opAll(conn, "/statuses")).filter((s) => s.isClosed === true).map((s) => Number(s.id)));

    const scope: object[] = [{ status: { operator: "*", values: [] } }];
    if (c.projects.length) scope.push({ project: { operator: "=", values: projectIds.map(String) } });
    const changed = await opAll(conn, "/work_packages", {
      filters: FILTERS(c.cursor ? [...scope, { updatedAt: { operator: "<>d", values: [c.cursor, ""] } }] : scope),
      sortBy: JSON.stringify([["updatedAt", "asc"]]),
    });
    let cursor = c.cursor;
    for (const w of changed) {
      const desc = rawText(w.description);
      const extra = c.linkField ? rawText(w[c.linkField]) : "";
      const links = linksIn(desc, extra);
      const statusId = linkId(w, "status");
      const v = {
        organizationId: c.organizationId,
        connectionId: c.id,
        externalId: Number(w.id),
        projectExternalId: linkId(w, "project"),
        projectName: linkTitle(w, "project"),
        subject: String(w.subject ?? "").slice(0, 500) || `#${w.id}`,
        type: linkTitle(w, "type"),
        status: linkTitle(w, "status"),
        isClosed: statusId !== null && closed.has(statusId),
        priority: linkTitle(w, "priority"),
        assignee: linkTitle(w, "assignee"),
        author: linkTitle(w, "author"),
        startDate: (w.startDate as string | null) ?? null,
        dueDate: (w.dueDate as string | null) ?? null,
        percentDone: typeof w.percentageDone === "number" ? w.percentageDone : null,
        excerpt: desc.replace(/\s+/g, " ").trim().slice(0, 600) || null,
        links,
        updatedAtExt: w.updatedAt ? new Date(String(w.updatedAt)) : null,
        createdAtExt: w.createdAt ? new Date(String(w.createdAt)) : null,
        syncedAt: started,
      };
      const [row] = await db
        .insert(pmTasks)
        .values(v)
        .onConflictDoUpdate({ target: [pmTasks.connectionId, pmTasks.externalId], set: v })
        .returning({ id: pmTasks.id });
      await db.delete(pmTaskLinks).where(eq(pmTaskLinks.taskId, row!.id));
      if (links.length) await db.insert(pmTaskLinks).values(links.map((l) => ({ taskId: row!.id, organizationId: c.organizationId, kind: l.kind, entityId: l.id }))).onConflictDoNothing();
      if (w.updatedAt && (!cursor || String(w.updatedAt) > cursor)) cursor = String(w.updatedAt);
    }

    // Deleted (or moved out of scope) in OpenProject: ids only, then drop the rest.
    const ids = (await opAll(conn, "/work_packages", { filters: FILTERS(scope), select: "total,elements/id" })).map((w) => Number(w.id));
    const gone = ids.length
      ? await db.delete(pmTasks).where(and(eq(pmTasks.connectionId, c.id), notInArray(pmTasks.externalId, ids))).returning({ id: pmTasks.id })
      : await db.delete(pmTasks).where(eq(pmTasks.connectionId, c.id)).returning({ id: pmTasks.id });

    await db.update(pmConnections).set({ cursor, lastSyncAt: started, lastError: null }).where(eq(pmConnections.id, c.id));
    return { projects: projects.length, changed: changed.length, total: ids.length, removed: gone.length };
  } catch (err) {
    await db.update(pmConnections).set({ lastError: (err as Error).message.slice(0, 500), lastSyncAt: started }).where(eq(pmConnections.id, c.id));
    throw err;
  }
}

export async function syncAll() {
  for (const c of await db.select().from(pmConnections).where(eq(pmConnections.enabled, true))) {
    await syncConnection(c).catch((err) => console.warn(`[pm] ${c.name}: ${(err as Error).message}`));
  }
}

// Who the token is (the connection test).
export async function whoAmI(conn: OpConn) {
  const me = await op(conn, "/users/me");
  return { name: String(me.name ?? me.login ?? "?"), login: String(me.login ?? "") };
}

registerJob({ name: "pm-sync", everyMs: 5 * 60_000, run: syncAll });
