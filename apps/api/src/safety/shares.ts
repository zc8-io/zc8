// Public links to the Safety app's lobby panels (DECISIONS.md D76; committees.panel_shares): the token
// (48 hex, shown once, SHA-256 stored) opens one panel (work or public) of one org at /s/{token}, the same
// address as kiosk dashboard links -- routes/shares.ts tries a dashboard share first, then this.
import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { bindTenant, ownerDb } from "../db/client";
import { organization } from "../db/auth/schema";
import { panelShares, type SAFETY_PANELS } from "../db/committees/schema";
import { shareTokenHash } from "../kiosk/shares";

export type PanelSystem = (typeof SAFETY_PANELS)[number];
export type ResolvedPanelShare = { system: PanelSystem; orgId: string; orgName: string };

export async function resolvePanelShare(token: string): Promise<ResolvedPanelShare | null> {
  if (!/^[0-9a-f]{48}$/.test(token)) return null;
  // cross-org by nature (the token decides the org): owner pool, then the request is bound to that org
  const [row] = await ownerDb
    .select({ share: panelShares, orgName: organization.name })
    .from(panelShares)
    .innerJoin(organization, eq(organization.id, panelShares.organizationId))
    .where(eq(panelShares.tokenSha256, shareTokenHash(token)));
  if (!row || row.share.revokedAt || (row.share.expiresAt && row.share.expiresAt < new Date())) return null;
  await bindTenant(row.share.organizationId);
  return { system: row.share.system, orgId: row.share.organizationId, orgName: row.orgName };
}

export const newShareToken = () => randomBytes(24).toString("hex");
