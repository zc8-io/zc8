// Safety-committee (CIPA) data access -- now over the multi-tenant `committees` schema in the main
// database (committee_incidents / committee_work_kpis / committee_public_categories,
// src/db/committees/schema.ts) instead of the single-tenant CIPA database (DECISIONS.md D8).
// Same functions and behavior as before (ordering, onConflictDoUpdate on (year, month), null/false
// when nothing matched, slugify, color palette); every function now takes the committee it acts
// on, resolved per org by safetyCommitteeFor(). Incident ids are UUIDv7 (were serial integers).
// UI text stays Portuguese -- only this layer is English.
import { and, asc, eq, max } from "drizzle-orm";
import { db } from "../db/client";
import {
  committeeIncidents as incidents,
  committeePublicCategories as publicCategories,
  committeeWorkKpis as workKpis,
  workplaceCommittees,
} from "../db/committees/schema";

export type System = "work" | "public";

export type Incident = {
  id: string;
  system: System;
  year: number;
  month: number;
  day: number;
  severity: "red" | "yellow";
  type: string | null;
  category: string | null;
  description: string;
  notes: string;
};

// What the site sends to create/edit an incident (id and system come from the URL).
export type IncidentInput = {
  year: number;
  month: number;
  day: number;
  severity: "red" | "yellow";
  type?: string;
  category?: string;
  description?: string;
  notes?: string;
};

// The committee every safety-app call acts on: the org's active CIPA committee (type_code
// "CIPA"), created on first use -- a new tenant installing the safety app needs no setup step.
export type CommitteeRef = { id: string; organizationId: string };

export async function safetyCommitteeFor(organizationId: string): Promise<CommitteeRef> {
  const [existing] = await db
    .select({ id: workplaceCommittees.id })
    .from(workplaceCommittees)
    .where(and(eq(workplaceCommittees.organizationId, organizationId), eq(workplaceCommittees.typeCode, "CIPA"), eq(workplaceCommittees.isActive, true)))
    .orderBy(asc(workplaceCommittees.createdAt))
    .limit(1);
  if (existing) return { id: existing.id, organizationId };
  const [created] = await db
    .insert(workplaceCommittees)
    .values({
      organizationId,
      category: "health_and_safety",
      typeCode: "CIPA",
      displayName: { pt: "CIPA", en: "Health & Safety Committee" },
    })
    .returning({ id: workplaceCommittees.id });
  return { id: created!.id, organizationId };
}

// Columns returned to the site, in Incident's field order.
const INCIDENT_COLUMNS = {
  id: incidents.id,
  system: incidents.system,
  year: incidents.year,
  month: incidents.month,
  day: incidents.day,
  severity: incidents.severity,
  type: incidents.type,
  category: incidents.category,
  description: incidents.description,
  notes: incidents.notes,
};

export async function listIncidents(c: CommitteeRef, system: System, year: number, month: number): Promise<Incident[]> {
  return (await db
    .select(INCIDENT_COLUMNS)
    .from(incidents)
    .where(and(eq(incidents.committeeId, c.id), eq(incidents.system, system), eq(incidents.year, year), eq(incidents.month, month)))
    .orderBy(asc(incidents.day), asc(incidents.createdAt))) as Incident[];
}

export async function createIncident(c: CommitteeRef, system: System, input: IncidentInput, createdBy?: string): Promise<Incident> {
  const [row] = await db
    .insert(incidents)
    .values({
      organizationId: c.organizationId,
      committeeId: c.id,
      system,
      year: input.year,
      month: input.month,
      day: input.day,
      severity: input.severity,
      type: input.type ?? null,
      category: input.category ?? null,
      description: input.description ?? "",
      notes: input.notes ?? "",
      createdBy: createdBy ?? null,
    })
    .returning(INCIDENT_COLUMNS);
  return row as Incident;
}

export async function updateIncident(c: CommitteeRef, system: System, id: string, input: IncidentInput): Promise<Incident | null> {
  const [row] = await db
    .update(incidents)
    .set({
      year: input.year,
      month: input.month,
      day: input.day,
      severity: input.severity,
      type: input.type ?? null,
      category: input.category ?? null,
      description: input.description ?? "",
      notes: input.notes ?? "",
    })
    .where(and(eq(incidents.id, id), eq(incidents.committeeId, c.id), eq(incidents.system, system)))
    .returning(INCIDENT_COLUMNS);
  return (row as Incident) ?? null;
}

export async function deleteIncident(c: CommitteeRef, system: System, id: string): Promise<boolean> {
  const rows = await db
    .delete(incidents)
    .where(and(eq(incidents.id, id), eq(incidents.committeeId, c.id), eq(incidents.system, system)))
    .returning({ id: incidents.id });
  return rows.length > 0;
}

// ===== Work KPIs (man-hours / lost days) — "work" system only =====

export type WorkKpi = { manHours: number; lostDays: number };

export async function getWorkKpi(c: CommitteeRef, year: number, month: number): Promise<WorkKpi> {
  const [row] = await db
    .select({ manHours: workKpis.manHours, lostDays: workKpis.lostDays })
    .from(workKpis)
    .where(and(eq(workKpis.committeeId, c.id), eq(workKpis.year, year), eq(workKpis.month, month)));
  return row ?? { manHours: 0, lostDays: 0 };
}

export async function saveWorkKpi(c: CommitteeRef, year: number, month: number, kpi: WorkKpi): Promise<void> {
  await db
    .insert(workKpis)
    .values({ organizationId: c.organizationId, committeeId: c.id, year, month, manHours: kpi.manHours, lostDays: kpi.lostDays })
    .onConflictDoUpdate({
      target: [workKpis.committeeId, workKpis.year, workKpis.month],
      set: { manHours: kpi.manHours, lostDays: kpi.lostDays },
    });
}

export async function listWorkKpisForYear(c: CommitteeRef, year: number): Promise<(WorkKpi & { month: number })[]> {
  return db
    .select({ month: workKpis.month, manHours: workKpis.manHours, lostDays: workKpis.lostDays })
    .from(workKpis)
    .where(and(eq(workKpis.committeeId, c.id), eq(workKpis.year, year)));
}

// ===== Public (floating population) categories =====

export type PublicCategory = { key: string; name: string; color: string };

// Palette for new categories — same as the old app.
const PALETTE = ["#c62828", "#ad1457", "#4527a0", "#283593", "#0277bd", "#ef6c00", "#4e342e"];

// Turns a name into a "key" (slug): no accents, lowercase, letters/numbers only.
function slugify(name: string) {
  return name
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export async function listPublicCategories(c: CommitteeRef): Promise<PublicCategory[]> {
  return db
    .select({ key: publicCategories.key, name: publicCategories.name, color: publicCategories.color })
    .from(publicCategories)
    .where(eq(publicCategories.committeeId, c.id))
    .orderBy(asc(publicCategories.sortOrder));
}

// Creates (or returns, if the key already exists) a category from its name.
export async function createPublicCategory(c: CommitteeRef, name: string): Promise<PublicCategory> {
  const key = slugify(name);
  if (!key) throw new Error("Invalid category name");
  const existing = await listPublicCategories(c);
  const found = existing.find((x) => x.key === key);
  if (found) return found;
  const color = PALETTE[existing.length % PALETTE.length]!;
  const [last] = await db.select({ n: max(publicCategories.sortOrder) }).from(publicCategories).where(eq(publicCategories.committeeId, c.id));
  const [row] = await db
    .insert(publicCategories)
    .values({ organizationId: c.organizationId, committeeId: c.id, key, name: name.trim(), color, sortOrder: (last?.n ?? 0) + 1 })
    .returning({ key: publicCategories.key, name: publicCategories.name, color: publicCategories.color });
  return row as PublicCategory;
}

// ===== Panel (TV screens) support queries =====

export async function listIncidentsForYear(c: CommitteeRef, system: System, year: number): Promise<Incident[]> {
  return (await db
    .select(INCIDENT_COLUMNS)
    .from(incidents)
    .where(and(eq(incidents.committeeId, c.id), eq(incidents.system, system), eq(incidents.year, year)))
    .orderBy(asc(incidents.month), asc(incidents.day), asc(incidents.createdAt))) as Incident[];
}

// Every distinct date (across all years) that had an incident — for the "consecutive days
// without an incident" streak and its record.
export async function listIncidentDates(c: CommitteeRef, system: System): Promise<{ year: number; month: number; day: number }[]> {
  return db
    .selectDistinct({ year: incidents.year, month: incidents.month, day: incidents.day })
    .from(incidents)
    .where(and(eq(incidents.committeeId, c.id), eq(incidents.system, system)))
    .orderBy(asc(incidents.year), asc(incidents.month), asc(incidents.day));
}
