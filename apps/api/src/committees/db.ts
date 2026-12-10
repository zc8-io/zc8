// Workplace-committee data access — Drizzle query builder over the `committees` schema (see
// src/db/committees/schema.ts), same style as src/safety/db.ts. Reuses the registry's own `db`
// (src/db/client.ts, DATABASE_URL) rather than a separate connection: unlike CIPA's
// one-database-per-concept model, this is multi-tenant data meant to live in one shared
// database with organization_id as the isolation column.
import { and, asc, desc, eq } from "drizzle-orm";
import { db } from "../db/client";
import {
  committeeEventAttendees,
  committeeEvents,
  committeeMembers,
  workplaceCommittees,
  type CommitteeCategory,
  type CommitteeEvent,
  type CommitteeEventAttendee,
  type CommitteeMember,
  type NewCommitteeEvent,
  type NewCommitteeEventAttendee,
  type NewCommitteeMember,
  type NewWorkplaceCommittee,
  type WorkplaceCommittee,
} from "../db/committees/schema";

// ===== Committees =====

export async function createCommittee(input: NewWorkplaceCommittee): Promise<WorkplaceCommittee> {
  const [row] = await db.insert(workplaceCommittees).values(input).returning();
  return row;
}

export async function getCommitteesByOrganization(organizationId: string): Promise<WorkplaceCommittee[]> {
  return db
    .select()
    .from(workplaceCommittees)
    .where(eq(workplaceCommittees.organizationId, organizationId))
    .orderBy(asc(workplaceCommittees.createdAt));
}

export async function getCommitteeById(id: string): Promise<WorkplaceCommittee | null> {
  const [row] = await db.select().from(workplaceCommittees).where(eq(workplaceCommittees.id, id));
  return row ?? null;
}

// ===== Members =====

export async function addCommitteeMember(input: NewCommitteeMember): Promise<CommitteeMember> {
  const [row] = await db.insert(committeeMembers).values(input).returning();
  return row;
}

export async function getCommitteeMembers(committeeId: string): Promise<CommitteeMember[]> {
  return db
    .select()
    .from(committeeMembers)
    .where(eq(committeeMembers.committeeId, committeeId))
    .orderBy(asc(committeeMembers.mandateStartDate));
}

// Closes a member's mandate (sets the end date) rather than deleting the row — keeps the
// historical record of who served, for the same audit-trail reasons committee_events keeps
// eventNotes instead of being overwritten.
export async function endCommitteeMembership(memberId: string, endDate: string): Promise<CommitteeMember | null> {
  const [row] = await db
    .update(committeeMembers)
    .set({ mandateEndDate: endDate })
    .where(eq(committeeMembers.id, memberId))
    .returning();
  return row ?? null;
}

// ===== Events =====

export async function createCommitteeEvent(input: NewCommitteeEvent): Promise<CommitteeEvent> {
  const [row] = await db.insert(committeeEvents).values(input).returning();
  return row;
}

export async function getCommitteeEvents(committeeId: string): Promise<CommitteeEvent[]> {
  return db
    .select()
    .from(committeeEvents)
    .where(eq(committeeEvents.committeeId, committeeId))
    .orderBy(desc(committeeEvents.scheduledAt));
}

// The specifically-requested cross-committee helper: every event belonging to any committee of
// `category` within `organizationId` — e.g. every health_and_safety event across all of an
// org's safety committees (CIPA, fire brigade, ergonomics, ...), not just one committee's.
export async function getCommitteeEventsByCategory(
  organizationId: string,
  category: CommitteeCategory,
): Promise<CommitteeEvent[]> {
  const rows = await db
    .select({
      id: committeeEvents.id,
      committeeId: committeeEvents.committeeId,
      eventType: committeeEvents.eventType,
      title: committeeEvents.title,
      description: committeeEvents.description,
      scheduledAt: committeeEvents.scheduledAt,
      completedAt: committeeEvents.completedAt,
      status: committeeEvents.status,
      eventNotes: committeeEvents.eventNotes,
      attachments: committeeEvents.attachments,
      createdAt: committeeEvents.createdAt,
    })
    .from(committeeEvents)
    .innerJoin(workplaceCommittees, eq(committeeEvents.committeeId, workplaceCommittees.id))
    .where(and(eq(workplaceCommittees.organizationId, organizationId), eq(workplaceCommittees.category, category)))
    .orderBy(desc(committeeEvents.scheduledAt));
  return rows as CommitteeEvent[];
}

// ===== Attendees =====

// Upsert, not insert-only: an invite (status "pending") created ahead of the event gets updated
// in place when the attendee actually responds, rather than needing a separate update call.
export async function recordEventAttendance(input: NewCommitteeEventAttendee): Promise<CommitteeEventAttendee> {
  const [row] = await db
    .insert(committeeEventAttendees)
    .values(input)
    .onConflictDoUpdate({
      target: [committeeEventAttendees.eventId, committeeEventAttendees.userId],
      set: { status: input.status },
    })
    .returning();
  return row;
}

export async function getEventAttendees(eventId: string): Promise<CommitteeEventAttendee[]> {
  return db.select().from(committeeEventAttendees).where(eq(committeeEventAttendees.eventId, eventId));
}

// Digital sign-off on the meeting minutes, for audit-trail compliance — sets signedAt, leaves
// status untouched (signing off doesn't imply attendance status; an "excused" attendee can still
// countersign minutes they later reviewed).
export async function signEventMinutes(eventId: string, userId: string): Promise<CommitteeEventAttendee | null> {
  const [row] = await db
    .update(committeeEventAttendees)
    .set({ signedAt: new Date() })
    .where(and(eq(committeeEventAttendees.eventId, eventId), eq(committeeEventAttendees.userId, userId)))
    .returning();
  return row ?? null;
}
