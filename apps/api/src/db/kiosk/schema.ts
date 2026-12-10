// Dashboards and the displays (videowalls / remote TVs) that show them -- apps/docs/src/content/docs/engineering/
// ARCHITECTURE.md §6. A dashboard is a stored spec rendered by a generic engine (no deploy per
// dashboard); `visibility: "public"` ones are what displays and the public site may show, fed live
// by NATS `pub.{dashboard}.{widget}` (apps/docs/src/content/docs/engineering/nats-design.md -- {dashboard} is this table's UUIDv7
// as 32 hex, the same identity rule as org/team/device).
//
// A display is a device identity, not a user: it pairs once (display_pairings: the TV shows a code,
// an admin types it in the displays app), then holds a long-lived token zk1_{player}_{secret}
// whose SHA-256 is stored here -- never the token itself, same posture as
// public.device_credentials. No keyboard login on a TV, ever.
import { sql } from "drizzle-orm";
import { foreignKey, index, integer, pgSchema, text, timestamp, unique, uuid } from "drizzle-orm/pg-core";
import { jsonb } from "../jsonb";
import { organization, team, user } from "../auth/schema";
import { assets } from "../schema";

// D75: schema "kiosk" (was "dashboards"), the Kiosk app; TS names (displays, ...) predate it.
export const kioskSchema = pgSchema("kiosk");

// App pages a kiosk can show (D76): another app's own page, read with the player's token -- the app keeps
// owning it (the Safety panels live in the Safety app, not in kiosk dashboards).
export const KIOSK_PAGES = ["safety/work", "safety/public"] as const;
export type KioskPage = (typeof KIOSK_PAGES)[number];

export const DASHBOARD_VISIBILITIES = ["private", "team", "org", "public"] as const;
export type DashboardVisibility = (typeof DASHBOARD_VISIBILITIES)[number];

export const dashboards = kioskSchema.table(
  "dashboards",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    // Owning team, null = org-level dashboard.
    teamId: uuid("team_id").references(() => team.id, { onDelete: "set null" }),
    slug: text("slug").notNull(),
    title: text("title").notNull(),
    // Widget layout + data bindings (sensor/device/asset ids, sensor_type, time range). The
    // engine that renders it is not built yet -- /public/tv/* are the first two to port.
    spec: jsonb("spec").notNull().default({}),
    visibility: text("visibility").$type<DashboardVisibility>().notNull().default("private"),
    createdBy: uuid("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique("dashboards_org_slug_key").on(table.organizationId, table.slug),
    foreignKey({
      name: "dashboards_team_same_org_fk",
      columns: [table.organizationId, table.teamId],
      foreignColumns: [team.organizationId, team.id],
    }),
  ],
);

export const playlists = kioskSchema.table("playlists", {
  id: uuid("id").primaryKey().default(sql`uuidv7()`),
  organizationId: uuid("organization_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const playlistItems = kioskSchema.table(
  "playlist_items",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    playlistId: uuid("playlist_id")
      .notNull()
      .references(() => playlists.id, { onDelete: "cascade" }),
    // a kiosk dashboard, or (D76) an app page -- exactly one of the two
    dashboardId: uuid("dashboard_id").references(() => dashboards.id, { onDelete: "cascade" }),
    page: text("page").$type<KioskPage>(),
    position: integer("position").notNull(),
    durationSec: integer("duration_sec").notNull().default(30),
  },
  (table) => [unique("playlist_items_position_key").on(table.playlistId, table.position)],
);

export type PlayerTakeover = { url: string; startedAt: string; startedBy: string | null; label?: string };

export const players = kioskSchema.table(
  "players",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    // Where it physically hangs (a building/lobby asset).
    siteAssetId: uuid("site_asset_id").references(() => assets.id, { onDelete: "set null" }),
    playlistId: uuid("playlist_id").references(() => playlists.id, { onDelete: "set null" }),
    tokenSha256: text("token_sha256"),
    pairedAt: timestamp("paired_at", { withTimezone: true }),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    // The host agent next to the screen (tools/kiozc-agent, DECISIONS.md D34): its last NATS
    // heartbeat and what it reported (version, uptime, CPU temperature, screen power, ...), and the
    // last screenshot it answered with (JPEG data URL).
    agentSeenAt: timestamp("agent_seen_at", { withTimezone: true }),
    agentInfo: jsonb("agent_info").$type<Record<string, unknown>>(),
    // online | offline (D50): flipped online by a heartbeat, offline by the leader job after
    // OFFLINE_AFTER without one (src/fleet/presence.ts); each flip is a fleet.agent_events row.
    agentState: text("agent_state").$type<"online" | "offline">(),
    screenshot: text("screenshot"),
    screenshotAt: timestamp("screenshot_at", { withTimezone: true }),
    // Takeover (D72): while set, every screen of this player shows this URL instead of its own content,
    // until cleared ("back to normal") -- an event stream, an announcement page. The agent opens it in its
    // windows directly; a browser-only player shows it in the /d page.
    takeover: jsonb("takeover").$type<PlayerTakeover>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("displays_org_idx").on(table.organizationId),
    foreignKey({
      name: "displays_site_same_org_fk",
      columns: [table.organizationId, table.siteAssetId],
      foreignColumns: [assets.organization_id, assets.id],
    }),
  ],
);

// An unpaired TV's pairing attempt. It belongs to no org yet, which is why this isn't a displays
// row: the TV creates it (code + its own polling secret), an org admin claims it by code (creating
// the displays row and the display token), and the TV picks the token up once with its secret --
// token_enc (SECRETS_KEY) only lives here between the claim and that pickup, then the row is gone.
export const playerPairings = kioskSchema.table("player_pairings", {
  id: uuid("id").primaryKey().default(sql`uuidv7()`),
  code: text("code").notNull().unique(), // 6 digits, shown on the TV
  secretSha256: text("secret_sha256").notNull(), // the TV's polling secret
  playerId: uuid("player_id").references(() => players.id, { onDelete: "cascade" }),
  tokenEnc: text("token_enc"),
  // What the player reported when it asked for a code (DECISIONS.md D49): its monitors, so pairing
  // creates one screen per monitor already placed on the wall.
  info: jsonb("info").$type<PairingInfo>(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export type Monitor = { name?: string; x: number; y: number; width: number; height: number; primary?: boolean };
export type PairingInfo = { monitors?: Monitor[]; hostname?: string; agent?: string };

// A screen (DECISIONS.md D49): one monitor of a player (a `displays` row = the paired PC/Pi),
// placed on the player's videowall grid (up to 4 x 4 = 16), with its own aspect and orientation
// and its own content -- one dashboard or one playlist. Its UUIDv7 is its address: the player
// opens /d/{screen} on the monitor it maps to.
//   monitor   which physical output (index into the monitors the agent reports, sorted top-left
//             to bottom-right); null = by position on the wall
//   rotation  0/90/180/270: a monitor physically turned without the OS rotating it -- the page
//             rotates its content instead (works on X11 and Wayland alike)
export const SCREEN_ORIENTATIONS = ["landscape", "portrait"] as const;
export const MAX_SCREENS = 16;
export const WALL_SIZE = 4;

export const screens = kioskSchema.table(
  "screens",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    playerId: uuid("player_id")
      .notNull()
      .references(() => players.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    col: integer("col").notNull().default(0),
    row: integer("row").notNull().default(0),
    aspectW: integer("aspect_w").notNull().default(16),
    aspectH: integer("aspect_h").notNull().default(9),
    orientation: text("orientation").$type<(typeof SCREEN_ORIENTATIONS)[number]>().notNull().default("landscape"),
    rotation: integer("rotation").notNull().default(0),
    monitor: integer("monitor"),
    dashboardId: uuid("dashboard_id").references(() => dashboards.id, { onDelete: "set null" }),
    // D76: an app page shown on its own (instead of a dashboard or a playlist)
    page: text("page").$type<KioskPage>(),
    playlistId: uuid("playlist_id").references(() => playlists.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("screens_display_idx").on(table.playerId), unique("screens_display_cell_key").on(table.playerId, table.col, table.row)],
);
export type Screen = typeof screens.$inferSelect;

// Public share links (DECISIONS.md D10): anyone with the link sees the dashboard at /s/{token}, no
// login. Only the token's SHA-256 is stored; the token is shown once. It is also the viewer's NATS
// credential (zp1_{token}): services/nats-auth grants only pub.{dashboard}.> for it. Revoking or
// expiring a share cuts both the page and the live feed (nats-auth caches 60s).
export const dashboardShares = kioskSchema.table(
  "dashboard_shares",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    dashboardId: uuid("dashboard_id")
      .notNull()
      .references(() => dashboards.id, { onDelete: "cascade" }),
    tokenSha256: text("token_sha256").notNull().unique(),
    label: text("label"),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdBy: uuid("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("dashboard_shares_dashboard_idx").on(table.dashboardId)],
);

export type Dashboard = typeof dashboards.$inferSelect;
export type Player = typeof players.$inferSelect;
