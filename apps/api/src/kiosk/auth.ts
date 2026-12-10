// Kiosk player identity: Authorization: Bearer zk1_{player}_{secret} (display = 32-hex token),
// verified against displays.token_sha256 in constant time. Also the heartbeat: last_seen_at moves
// at most every 30s per display.
import { createHash, timingSafeEqual } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { bindTenant, ownerDb as db } from "../db/client";
import { organization } from "../db/auth/schema";
import { players } from "../db/kiosk/schema";

const HEX32 = /^[0-9a-f]{32}$/;
const toUuid = (h: string) => `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;

export type PlayerIdentity = { id: string; name: string; organizationId: string; orgSlug: string; orgName: string; playlistId: string | null };

export async function authenticatePlayer(header: string | null): Promise<PlayerIdentity | null> {
  // zk1_{player id}_{secret} (D75)
  const token = header && /^Bearer zk1_/.test(header) ? header.slice(7) : null;
  if (!token) return null;
  const [, hex, secret] = token.split("_");
  if (!hex || !secret || !HEX32.test(hex)) return null;
  const [row] = await db
    .select({ d: players, orgSlug: organization.slug, orgName: organization.name })
    .from(players)
    .innerJoin(organization, eq(organization.id, players.organizationId))
    .where(eq(players.id, toUuid(hex)));
  if (!row?.d.tokenSha256) return null;
  const got = Buffer.from(createHash("sha256").update(secret).digest("hex"));
  const want = Buffer.from(row.d.tokenSha256);
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  await db
    .update(players)
    .set({ lastSeenAt: new Date() })
    .where(sql`${players.id} = ${row.d.id} and (${players.lastSeenAt} is null or ${players.lastSeenAt} < now() - interval '30 seconds')`);
  await bindTenant(row.d.organizationId); // the rest of the request sees only this org (RLS)
  return { id: row.d.id, name: row.d.name, organizationId: row.d.organizationId, orgSlug: row.orgSlug, orgName: row.orgName, playlistId: row.d.playlistId };
}
