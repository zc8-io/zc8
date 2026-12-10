// Resource-grant data access (see src/db/access/schema.ts). The grant/revoke/list functions use
// the plain query builder like src/safety/db.ts and src/committees/db.ts; canSubjectAccessSensor
// is hand-written SQL via db.execute(sql`...`) because Drizzle's query builder has no clean
// sugar for a recursive CTE, and a hand-verified raw query is more trustworthy here than fighting
// the builder to produce one. Verified against synthetic data (Building > Floor > Room > sensor,
// a grant on Building only) before being adapted to the real assets/sensors tables: a grant two
// levels up correctly resolves true for the sensor, and a grant on an unrelated sibling asset
// correctly resolves false -- no leakage across branches of the tree.
import { and, eq, sql } from "drizzle-orm";
import { db } from "../db/client";
import {
  resourceGrants,
  type NewResourceGrant,
  type ResourceGrant,
  type ResourceGrantSubjectKind,
} from "../db/access/schema";

export async function grantAssetAccess(input: NewResourceGrant & { assetId: string }): Promise<ResourceGrant> {
  const [row] = await db.insert(resourceGrants).values(input).returning();
  return row;
}

export async function grantSensorAccess(input: NewResourceGrant & { sensorId: string }): Promise<ResourceGrant> {
  const [row] = await db.insert(resourceGrants).values(input).returning();
  return row;
}

export async function revokeGrant(id: string): Promise<boolean> {
  const rows = await db.delete(resourceGrants).where(eq(resourceGrants.id, id)).returning({ id: resourceGrants.id });
  return rows.length > 0;
}

export async function listGrantsForSubject(
  organizationId: string,
  subjectKind: ResourceGrantSubjectKind,
  subjectId: string,
): Promise<ResourceGrant[]> {
  return db
    .select()
    .from(resourceGrants)
    .where(
      and(
        eq(resourceGrants.organizationId, organizationId),
        eq(resourceGrants.subjectKind, subjectKind),
        eq(resourceGrants.subjectId, subjectId),
      ),
    );
}

// Does `subjectKind`/`subjectId` have `permission` on `sensorId`, either directly or via a grant
// on any ancestor asset in the sensor's asset's parent_asset_id chain (src/db/schema.ts)? Walks
// the chain with a recursive CTE rather than requiring one grant row per descendant sensor --
// granting a building covers every room and sensor under it immediately, including ones added
// to the tree after the grant was created.
export async function canSubjectAccessSensor(
  subjectKind: ResourceGrantSubjectKind,
  subjectId: string,
  sensorId: string,
  permission: "view" | "edit" = "view",
): Promise<boolean> {
  const rows = await db.execute<{ has_access: boolean }>(sql`
    WITH RECURSIVE asset_ancestors AS (
      SELECT a.id, a.parent_asset_id
      FROM assets a
      WHERE a.id = (SELECT asset_id FROM sensors WHERE id = ${sensorId})
      UNION ALL
      SELECT a.id, a.parent_asset_id
      FROM assets a
      JOIN asset_ancestors aa ON a.id = aa.parent_asset_id
    )
    SELECT EXISTS (
      SELECT 1 FROM access.resource_grants g
      WHERE g.subject_kind = ${subjectKind}
        AND g.subject_id = ${subjectId}
        AND g.permission = ${permission}
        AND (g.sensor_id = ${sensorId} OR g.asset_id IN (SELECT id FROM asset_ancestors))
    ) AS has_access
  `);
  return rows[0]?.has_access ?? false;
}
