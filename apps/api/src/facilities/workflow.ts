// Facilities (DECISIONS.md D44) -- the request / work-order state machine, kept pure so it's tested
// on its own (test/facilities.test.ts). The routes (src/routes/facilities.ts) only load, check who
// may act (rights), apply what this returns and write the history.
//
// Practice it follows (CMMS request -> triage -> work order -> execute -> close -> verify):
//   * anyone reports with few fields (what, where, a photo); the facilities team triages: category,
//     priority (four tiers, each with an SLA to respond and to resolve), duplicates, rejection;
//   * work is done through work orders, one per technician/trade, with instructions, a due date,
//     holds with a reason (waiting for parts, no access), and a close-out (what was done, cause,
//     time, parts);
//   * the request follows its work orders (rollup) and is resolved when they're all done; the
//     requester then confirms (and rates) or reopens within REOPEN_DAYS -- the loop closes with them;
//   * every step leaves an event: who, when, from what to what, why.
//
// On the map: new/assigned = red (waiting), in progress/on hold = yellow, resolved/closed = green for
// the org's resolvedVisibleHours after it was resolved, then off the map.

export const CATEGORIES = ["leak", "plumbing", "lighting", "electrical", "hvac", "doors_locks", "furniture", "broken", "cleaning", "pest", "grounds", "safety", "other"] as const;
export type Category = (typeof CATEGORIES)[number];

export const PRIORITIES = ["low", "medium", "high", "urgent"] as const;
export type Priority = (typeof PRIORITIES)[number];

export const REQUEST_STATUSES = ["new", "assigned", "in_progress", "on_hold", "resolved", "closed", "cancelled"] as const;
export type RequestStatus = (typeof REQUEST_STATUSES)[number];

export const WORK_ORDER_STATUSES = ["open", "assigned", "in_progress", "on_hold", "done", "cancelled"] as const;
export type WorkOrderStatus = (typeof WORK_ORDER_STATUSES)[number];

// Hours to first response (triage) and to resolution, per priority.
export const DEFAULT_SLA: Record<Priority, { respond: number; resolve: number }> = {
  urgent: { respond: 1, resolve: 4 },
  high: { respond: 4, resolve: 24 },
  medium: { respond: 24, resolve: 72 },
  low: { respond: 72, resolve: 240 },
};

// What a category suggests when the requester doesn't say (a leak floods, a hazard hurts).
export const SUGGESTED_PRIORITY: Partial<Record<Category, Priority>> = { leak: "high", safety: "urgent", electrical: "high" };

export const REOPEN_DAYS = 14;
export const MAX_RESOLVED_VISIBLE_HOURS = 24 * 90;

const H = 3_600_000;

export function slaTargets(createdAt: Date, priority: Priority, sla: Partial<Record<Priority, { respond: number; resolve: number }>> | null | undefined) {
  const s = sla?.[priority] ?? DEFAULT_SLA[priority];
  return { respondBy: new Date(createdAt.getTime() + s.respond * H), resolveBy: new Date(createdAt.getTime() + s.resolve * H) };
}

export const OPEN_REQUEST: readonly RequestStatus[] = ["new", "assigned", "in_progress", "on_hold"];
export const isOpenRequest = (s: RequestStatus) => OPEN_REQUEST.includes(s);

export type PinColor = "red" | "yellow" | "green";
// The pin a request shows on the map now (null = not on the map).
export function pinColor(r: { status: RequestStatus; resolvedAt: Date | null }, resolvedVisibleHours: number, now = Date.now()): PinColor | null {
  switch (r.status) {
    case "new":
    case "assigned":
      return "red";
    case "in_progress":
    case "on_hold":
      return "yellow";
    case "resolved":
    case "closed":
      return r.resolvedAt && now - r.resolvedAt.getTime() <= resolvedVisibleHours * H ? "green" : null;
    case "cancelled":
      return null;
  }
}

// The request's state from its work orders (after any work-order change). Closed and cancelled
// requests don't move; with no live work order the request waits again (new), unless it was
// resolved without one.
export function rollup(current: RequestStatus, workOrders: readonly WorkOrderStatus[]): RequestStatus {
  if (current === "closed" || current === "cancelled") return current;
  const live = workOrders.filter((s) => s !== "cancelled");
  if (!live.length) return current === "resolved" ? "resolved" : "new";
  if (live.includes("in_progress")) return "in_progress";
  if (live.includes("on_hold")) return "on_hold";
  if (live.some((s) => s === "open" || s === "assigned")) return "assigned";
  return "resolved";
}

// ── request actions ──────────────────────────────────────────────────────────────────────────
export const REQUEST_ACTIONS = ["comment", "cancel", "duplicate", "resolve", "close", "confirm", "reopen"] as const;
export type RequestAction = (typeof REQUEST_ACTIONS)[number];

// Who is acting on the request: its requester, and/or a manager of the app (dispatcher, admin).
export type Actor = { requester: boolean; manager: boolean };

export type RequestState = { status: RequestStatus; resolvedAt: Date | null; liveWorkOrders: number; unfinishedWorkOrders: number };
export type RequestInput = { note?: string | null; duplicateOf?: string | null; rating?: number | null };

// The status the action leads to, or why it can't be done.
export function requestAction(r: RequestState, action: RequestAction, who: Actor, input: RequestInput = {}, now = Date.now()): { to: RequestStatus } | { error: string } {
  const note = input.note?.trim();
  switch (action) {
    case "comment":
      return note ? { to: r.status } : { error: "write the comment" };
    case "cancel":
      if (!isOpenRequest(r.status)) return { error: "only an open request can be cancelled" };
      if (!who.manager && !(who.requester && r.status === "new")) return { error: "the requester may cancel only before the work is planned; ask the facilities team" };
      return { to: "cancelled" };
    case "duplicate":
      if (!who.manager) return { error: "only the facilities team marks duplicates" };
      if (!isOpenRequest(r.status)) return { error: "only an open request can be a duplicate" };
      return input.duplicateOf ? { to: "cancelled" } : { error: "say which request it duplicates" };
    case "resolve":
      if (!who.manager) return { error: "only the facilities team resolves requests" };
      if (!isOpenRequest(r.status)) return { error: "the request isn't open" };
      if (r.unfinishedWorkOrders > 0) return { error: "finish or cancel its work orders first" };
      return note || r.liveWorkOrders > 0 ? { to: "resolved" } : { error: "say what was done" };
    case "close":
      if (!who.manager) return { error: "only the facilities team closes requests (the requester confirms)" };
      return r.status === "resolved" ? { to: "closed" } : { error: "only a resolved request can be closed" };
    case "confirm":
      if (!who.requester) return { error: "only the requester confirms the fix" };
      if (r.status !== "resolved") return { error: "only a resolved request can be confirmed" };
      if (input.rating != null && !(Number.isInteger(input.rating) && input.rating >= 1 && input.rating <= 5)) return { error: "the rating is 1 to 5" };
      return { to: "closed" };
    case "reopen":
      if (!who.requester && !who.manager) return { error: "only the requester or the facilities team reopens a request" };
      if (r.status !== "resolved" && r.status !== "closed") return { error: "only a resolved request can be reopened" };
      if (!who.manager && r.resolvedAt && now - r.resolvedAt.getTime() > REOPEN_DAYS * 24 * H) return { error: `more than ${REOPEN_DAYS} days since it was resolved: open a new request` };
      return note ? { to: "new" } : { error: "say what is still wrong" };
  }
}

// ── work-order actions ───────────────────────────────────────────────────────────────────────
export const WORK_ORDER_ACTIONS = ["claim", "start", "hold", "resume", "complete", "cancel"] as const;
export type WorkOrderAction = (typeof WORK_ORDER_ACTIONS)[number];

// manager = dispatches (any work order); technician = may do work (operator); assignee = it's theirs.
export type WorkActor = { manager: boolean; technician: boolean; assignee: boolean };
export type WorkInput = { note?: string | null; resolution?: string | null; laborMinutes?: number | null };

export function workOrderAction(wo: { status: WorkOrderStatus; assigneeId: string | null }, action: WorkOrderAction, who: WorkActor, input: WorkInput = {}): { to: WorkOrderStatus; claim?: boolean } | { error: string } {
  const doer = who.manager || who.assignee;
  if (wo.status === "done" || wo.status === "cancelled") return { error: "the work order is finished" };
  switch (action) {
    case "claim":
      if (!who.technician && !who.manager) return { error: "only technicians take work orders" };
      return wo.assigneeId ? { error: "the work order already has a technician" } : { to: "assigned", claim: true };
    case "start":
      if (wo.status === "in_progress") return { error: "already in progress" };
      // An unassigned work order started by a technician becomes theirs.
      if (!wo.assigneeId && (who.technician || who.manager)) return { to: "in_progress", claim: true };
      return doer ? { to: "in_progress" } : { error: "only its technician or the facilities team starts it" };
    case "hold":
      if (!doer) return { error: "only its technician or the facilities team puts it on hold" };
      if (wo.status === "on_hold") return { error: "already on hold" };
      return input.note?.trim() ? { to: "on_hold" } : { error: "say why it's on hold (parts, access, ...)" };
    case "resume":
      if (!doer) return { error: "only its technician or the facilities team resumes it" };
      return wo.status === "on_hold" ? { to: "in_progress" } : { error: "it isn't on hold" };
    case "complete":
      if (!doer) return { error: "only its technician or the facilities team completes it" };
      if (!input.resolution?.trim()) return { error: "say what was done" };
      if (input.laborMinutes != null && !(Number.isInteger(input.laborMinutes) && input.laborMinutes >= 0 && input.laborMinutes <= 100_000)) return { error: "labor is whole minutes" };
      return { to: "done" };
    case "cancel":
      return who.manager ? { to: "cancelled" } : { error: "only the facilities team cancels work orders" };
  }
}

export const formatCode = (prefix: string, n: number) => `${prefix}${String(n).padStart(6, "0")}`;
