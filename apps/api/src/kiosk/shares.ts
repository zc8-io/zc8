// Share-link resolution (DECISIONS.md D10): a token is valid while its share is neither revoked nor
// expired and its dashboard is still public. Shared by the public routes (src/routes/shares.ts).
import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { bindTenant, ownerDb as db } from "../db/client";
import { organization } from "../db/auth/schema";
import { dashboardShares, dashboards } from "../db/kiosk/schema";
import type { DashboardSpec } from "./spec";

export const shareTokenHash = (token: string) => createHash("sha256").update(token).digest("hex");

export type ResolvedShare = {
  dashboardId: string;
  title: string;
  spec: DashboardSpec;
  orgId: string;
  orgSlug: string;
  orgName: string;
};

export async function resolveShare(token: string): Promise<ResolvedShare | null> {
  if (!/^[0-9a-f]{48}$/.test(token)) return null;
  const [row] = await db
    .select({ share: dashboardShares, dash: dashboards, orgSlug: organization.slug, orgName: organization.name })
    .from(dashboardShares)
    .innerJoin(dashboards, eq(dashboards.id, dashboardShares.dashboardId))
    .innerJoin(organization, eq(organization.id, dashboards.organizationId))
    .where(eq(dashboardShares.tokenSha256, shareTokenHash(token)));
  if (!row || row.share.revokedAt || (row.share.expiresAt && row.share.expiresAt < new Date()) || row.dash.visibility !== "public") return null;
  await bindTenant(row.dash.organizationId); // the rest of the request sees only this org (RLS)
  return {
    dashboardId: row.dash.id,
    title: row.dash.title,
    spec: row.dash.spec as DashboardSpec,
    orgId: row.dash.organizationId,
    orgSlug: row.orgSlug,
    orgName: row.orgName,
  };
}
