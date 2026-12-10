// Sites (DECISIONS.md D84; apps/docs engineering/sites.md): zc8 installs managed from this platform, each run
// by its zc-agent. A site belongs to one org; platform admins manage every site, an org's owners/admins
// manage their own on a plan with `sites` (Enterprise).
//
//   sites     the site: enrollment (one-time code -> the agent's public NKey), presence and last heartbeat,
//             its update policy (channel, auto in the window or approve-first, window, pin, canary)
//   releases  signed release manifests (platform-wide, owner-only): what a site may be updated to
//   updates   one approved update of one site to one release: approved -> waiting (window / canaries) ->
//             applying -> done | failed | rolled_back | canceled
//   commands  queued commands (resync, restart, logs, backup): delivered when the site is online, expire
//   events    the site's history and audit: online/offline/version, enroll, config, command, update
import { sql } from "drizzle-orm";
import { boolean, index, integer, pgSchema, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { bytea } from "../content/schema";
import { organization, user } from "../auth/schema";
import { devices } from "../schema";
import { jsonb } from "../jsonb";

export const sitesSchema = pgSchema("sites");

export const SITE_CHANNELS = ["stable", "beta"] as const;

// A site is an install this platform manages; a peer (step 6) is another platform that only shares data.
export const SITE_KINDS = ["site", "peer"] as const;
export type SiteKind = (typeof SITE_KINDS)[number];
// What a peer relays here: all its data, only public data (visibility p), or named devices (32-hex ids).
export type SiteShare = { scope: "all" | "public" | "devices"; devices?: string[] };
export type SiteChannel = (typeof SITE_CHANNELS)[number];

// Maintenance window: on these weekdays (0 = Sunday), starting at HH:MM site-local time, for `hours`.
export type SiteWindow = { days: number[]; start: string; hours: number; tz: string };

// What the zc-agent reports every 30 s (validated and trimmed by src/sites/agent.ts).
export type SiteStatus = {
  protocol?: number;
  capabilities?: string[];
  platform?: string;
  uptimeS?: number;
  components?: { name: string; service?: string; image?: string; version?: string; state?: string; health?: string }[];
  host?: { cpuPct?: number; memPct?: number; diskPct?: number; diskFreeGB?: number; load1?: number };
  backlog?: { pending?: number; oldestS?: number | null; relayed?: number; error?: string | null };
  sre?: { ok?: number; warn?: number; fail?: number; failing?: string[] };
  backups?: { lastAt?: string | null; ok?: boolean };
  update?: { id?: string; state?: string; step?: string; error?: string | null } | null;
  updateNeeded?: boolean;
};

export const sites = sitesSchema.table(
  "sites",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description"),
    kind: text("kind").$type<SiteKind>().notNull().default("site"),
    share: jsonb("share").$type<SiteShare>().notNull().default(sql`'{"scope":"all"}'::jsonb`),
    enabled: boolean("enabled").notNull().default(true),
    // Enrollment: the SHA-256 of a one-time code (short TTL); cleared when used.
    enrollCodeHash: text("enroll_code_hash"),
    enrollExpiresAt: timestamp("enroll_expires_at", { withTimezone: true }),
    // The zc-agent's public NKey (U...): how nats-auth finds the site. The private key never leaves the site.
    publicKey: text("public_key").unique(),
    enrolledAt: timestamp("enrolled_at", { withTimezone: true }),
    agentState: text("agent_state").$type<"online" | "offline">(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    agentVersion: text("agent_version"), // the site's release version
    status: jsonb("status").$type<SiteStatus>(),
    // Update policy (D84: approve-first in the maintenance window by default).
    channel: text("channel").$type<SiteChannel>().notNull().default("stable"),
    autoUpdate: boolean("auto_update").notNull().default(false),
    window: jsonb("window").$type<SiteWindow>().notNull().default(sql`'{"days":[0,1,2,3,4,5,6],"start":"02:00","hours":3,"tz":"America/Sao_Paulo"}'::jsonb`),
    pinnedVersion: text("pinned_version"),
    canary: boolean("canary").notNull().default(false),
    // Step 3: the apps the site's own zc8 installs for the org (devices: site_devices), and what the site
    // reported after applying its configuration last ({ version, at, ok, applied, skipped, error }).
    apps: jsonb("apps").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    configApplied: jsonb("config_applied").$type<{ version: string; at: string; ok: boolean; applied?: number; disabled?: number; skipped?: string[]; error?: string | null }>(),
    createdBy: uuid("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("sites_org_idx").on(t.organizationId)],
);

// A release manifest exactly as signed (tools/zc-release): `manifest` = the signed bytes (base64), `sig` =
// Ed25519 signature, `keyId` = the signer's public key (base64). `body` = the parsed manifest, for listing.
export type ReleaseBody = {
  schema: number;
  version: string;
  channel: SiteChannel;
  protocol: { min: number; max: number };
  migrations: boolean;
  notes?: string;
  images: Record<string, string>; // compose service -> image@sha256:digest
  binaries?: Record<string, Record<string, { url: string; sha256: string }>>; // agent -> os/arch -> file
  publishedAt: string;
};

export const releases = sitesSchema.table("releases", {
  id: uuid("id").primaryKey().default(sql`uuidv7()`),
  version: text("version").notNull().unique(),
  channel: text("channel").$type<SiteChannel>().notNull(),
  manifest: text("manifest").notNull(),
  sig: text("sig").notNull(),
  keyId: text("key_id").notNull(),
  body: jsonb("body").$type<ReleaseBody>().notNull(),
  withdrawn: boolean("withdrawn").notNull().default(false),
  createdBy: uuid("created_by").references(() => user.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const UPDATE_STATES = ["approved", "waiting", "applying", "done", "failed", "rolled_back", "canceled"] as const;
export type UpdateState = (typeof UPDATE_STATES)[number];

export const updates = sitesSchema.table(
  "updates",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    siteId: uuid("site_id").notNull().references(() => sites.id, { onDelete: "cascade" }),
    version: text("version").notNull(),
    fromVersion: text("from_version"),
    state: text("state").$type<UpdateState>().notNull().default("approved"),
    // why it waits ("window", "canaries", "offline") or the step it's on / failed at
    step: text("step"),
    error: text("error"),
    // approved outside the window on purpose (an urgent security release)
    now: boolean("now").notNull().default(false),
    auto: boolean("auto").notNull().default(false), // approved by the site's auto-update policy
    approvedBy: uuid("approved_by").references(() => user.id, { onDelete: "set null" }),
    approvedAt: timestamp("approved_at", { withTimezone: true }).notNull().defaultNow(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    log: jsonb("log").$type<{ at: string; step: string; ok: boolean; detail?: string }[]>().notNull().default(sql`'[]'::jsonb`),
  },
  (t) => [index("updates_site_idx").on(t.siteId, t.approvedAt), index("updates_version_idx").on(t.version, t.state)],
);

export const SITE_COMMANDS = ["status", "resync", "restart", "logs", "backup"] as const;
export type SiteCommand = (typeof SITE_COMMANDS)[number];

export const commands = sitesSchema.table(
  "commands",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    siteId: uuid("site_id").notNull().references(() => sites.id, { onDelete: "cascade" }),
    command: text("command").$type<SiteCommand>().notNull(),
    args: jsonb("args").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    state: text("state").$type<"queued" | "sent" | "done" | "failed" | "expired">().notNull().default("queued"),
    attempts: integer("attempts").notNull().default(0),
    result: jsonb("result").$type<Record<string, unknown>>(),
    createdBy: uuid("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    doneAt: timestamp("done_at", { withTimezone: true }),
  },
  (t) => [index("commands_site_idx").on(t.siteId, t.state, t.createdAt)],
);

export const SITE_EVENT_KINDS = ["enrolled", "online", "offline", "version", "config", "command", "update", "disabled", "enabled", "key_reset", "backfill"] as const;
export type SiteEventKind = (typeof SITE_EVENT_KINDS)[number];

export const events = sitesSchema.table(
  "events",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    siteId: uuid("site_id").notNull().references(() => sites.id, { onDelete: "cascade" }),
    kind: text("kind").$type<SiteEventKind>().notNull(),
    actor: uuid("actor").references(() => user.id, { onDelete: "set null" }), // null = the site or the platform
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
    detail: jsonb("detail").$type<Record<string, unknown>>(),
  },
  (t) => [index("events_site_at_idx").on(t.siteId, t.at)],
);

// Step 3: a device lives at one site at most; its readings then come in through that site's relay.
export const siteDevices = sitesSchema.table(
  "site_devices",
  {
    deviceId: uuid("device_id").primaryKey().references(() => devices.id, { onDelete: "cascade" }),
    siteId: uuid("site_id").notNull().references(() => sites.id, { onDelete: "cascade" }),
    organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    assignedAt: timestamp("assigned_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("site_devices_site_idx").on(t.siteId)],
);

export type Site = typeof sites.$inferSelect;
export type Release = typeof releases.$inferSelect;
export type SiteUpdate = typeof updates.$inferSelect;

// D96: a site's catch-up files (Parquet from its InfluxDB for a gap its relay could no longer send). Imported into
// the lake by services/output/lake (readings already there are skipped), then `data` is cleared.
export const BACKFILL_STATUS = ["pending", "imported", "failed"] as const;
export const backfillFiles = sitesSchema.table(
  "backfill_files",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    siteId: uuid("site_id").notNull().references(() => sites.id, { onDelete: "cascade" }),
    organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    rangeFrom: timestamp("range_from", { withTimezone: true }).notNull(),
    rangeTo: timestamp("range_to", { withTimezone: true }).notNull(),
    sha256: text("sha256").notNull(),
    size: integer("size").notNull(),
    data: bytea("data"),
    status: text("status").$type<(typeof BACKFILL_STATUS)[number]>().notNull().default("pending"),
    rows: integer("rows"),
    error: text("error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    importedAt: timestamp("imported_at", { withTimezone: true }),
  },
  (t) => [uniqueIndex("backfill_files_site_sha_key").on(t.siteId, t.sha256)],
);
