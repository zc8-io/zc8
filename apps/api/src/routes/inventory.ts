// Warehouse API (DECISIONS.md D39) -- an org app; each team keeps its own stock, the org its shared one.
//
//   GET    /api/orgs/:org/warehouse                  settings, rights, teams, locations, counts (?team= slice)
//   GET    /api/orgs/:org/warehouse/items            ?q&status&team&location&overdue  (max 500)
//   GET    /api/orgs/:org/warehouse/items/:id        the item + its history
//   GET    /api/orgs/:org/warehouse/lookup?code=     a scanned QR / RFID EPC / inventory number / serial -> items
//   POST   /api/orgs/:org/warehouse/items            create (code generated from settings when omitted)
//   PATCH  /api/orgs/:org/warehouse/items/:id
//   DELETE /api/orgs/:org/warehouse/items/:id
//   POST   /api/orgs/:org/warehouse/items/:id/actions { kind, locationId?, holderUserId?, holderName?, dueAt?, assetId?, note? }
//   POST/PATCH/DELETE /api/orgs/:org/warehouse/locations[/:id]
//   PUT    /api/orgs/:org/warehouse/settings         { codePrefix, codeDigits, nextSeq }   (org owners/admins)
//   GET    /api/orgs/:org/warehouse/people|devices|assets   pickers
//   GET    /api/warehouse/resolve/:id                the /w/{id} QR link: which org the item is in, if the
//                                                     signed-in user may see it
//
// Rights (src/access/team-rights.ts, D35): org owners/admins see and edit everything. Others see their
// teams' items and the org's shared stock (team_id null); team leads edit their team's items; any
// member may check out / return / move / audit the items they see. Org stock is edited by owners/admins.
import { oneOf } from "../lib/one-of";
import { placeFailure, registerEquipment } from "../places/register";
import { Elysia, t } from "elysia";
import { and, asc, desc, eq, ilike, inArray, isNull, lt, or, sql, type SQL } from "drizzle-orm";
import { db, ownerDb } from "../db/client";
import { member, organization, team, user } from "../db/auth/schema";
import { projects } from "../db/projects/schema";
import { assets, devices } from "../db/schema";
import { ITEM_STATUSES, LOCATION_KINDS, items, locations, movements, settings, type Item, type ItemStatus, type MovementKind } from "../db/inventory/schema";
import { isDenied, resolveAccess } from "../access/guard";
import { canEditTeamRow, teamRights, type TeamRights } from "../access/team-rights";

type Set = { status?: number | string };
type Ctx = { orgId: string; orgSlug: string; userId: string; rights: TeamRights; slice: string[] | null };

async function access(request: Request, set: Set, org: string, teamSlug?: string): Promise<Ctx | { error: string }> {
  const a = await resolveAccess(request, ["inventory"], { orgParam: "org" }, { org });
  if (isDenied(a)) {
    set.status = a.status;
    return { error: a.error };
  }
  if (a.kind !== "user") {
    set.status = 400;
    return { error: "the warehouse is per user" };
  }
  const rights = await teamRights(a);
  let slice: string[] | null = null;
  if (teamSlug) {
    const [tm] = await db.select({ id: projects.id }).from(projects).where(and(eq(projects.organizationId, a.orgId), eq(projects.slug, teamSlug)));
    if (!tm || (!rights.orgAdmin && !rights.member.has(tm.id))) {
      set.status = 404;
      return { error: "not found" };
    }
    slice = [tm.id];
  }
  return { orgId: a.orgId, orgSlug: a.orgSlug, userId: a.userId, rights, slice };
}

// Which items this caller sees: a ?team= slice, or everything (admins), or their teams + org stock.
function visible(ctx: Ctx): SQL | undefined {
  if (ctx.slice) return inArray(items.teamId, ctx.slice);
  if (ctx.rights.orgAdmin) return undefined;
  const mine = [...ctx.rights.member];
  return mine.length ? or(isNull(items.teamId), inArray(items.teamId, mine)) : isNull(items.teamId);
}
const canSee = (ctx: Ctx, teamId: string | null) => ctx.rights.orgAdmin || teamId === null || ctx.rights.member.has(teamId);
const canEdit = (ctx: Ctx, teamId: string | null) => canEditTeamRow(ctx.rights, teamId);

// ------------------------------------------------------------------ normalizers
export const normEpc = (s: string) => s.replace(/[\s:-]/g, "").toUpperCase();
const EPC = /^[0-9A-F]{8,64}$/;
const HEX32 = /^[0-9a-f]{32}$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const dashed = (h: string) => `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`.toLowerCase();

// What a scanned string names: an item id (QR: ".../w/{32 hex}", a bare 32-hex or dashed uuid), else
// free text to match against EPC / inventory number / serial.
export function parseScan(raw: string): { id: string } | { text: string } {
  const s = raw.trim();
  const m = /\/w\/([0-9a-f]{32})(?:[/?#]|$)/i.exec(s);
  if (m) return { id: dashed(m[1]!) };
  if (HEX32.test(s)) return { id: dashed(s) };
  if (UUID.test(s)) return { id: s.toLowerCase() };
  return { text: s };
}

export const formatCode = (prefix: string, digits: number, n: number) => `${prefix}${String(n).padStart(digits, "0")}`;

const isUnique = (err: unknown) => (err as { cause?: { errno?: string } })?.cause?.errno === "23505" || (err as { errno?: string })?.errno === "23505";

// ------------------------------------------------------------------ queries
const itemCols = {
  id: items.id,
  teamId: items.teamId,
  code: items.code,
  name: items.name,
  category: items.category,
  manufacturer: items.manufacturer,
  model: items.model,
  serialNumber: items.serialNumber,
  rfidEpc: items.rfidEpc,
  status: items.status,
  locationId: items.locationId,
  holderUserId: items.holderUserId,
  holderName: items.holderName,
  dueAt: items.dueAt,
  deviceId: items.deviceId,
  assetId: items.assetId,
  acquiredAt: items.acquiredAt,
  value: items.value,
  notes: items.notes,
  createdAt: items.createdAt,
  updatedAt: items.updatedAt,
};

async function userNames(ids: (string | null | undefined)[]) {
  const want = [...new Set(ids.filter((x): x is string => !!x))];
  if (!want.length) return new Map<string, string>();
  // auth.user isn't a tenant table: the owner pool, filtered to these ids.
  const rows = await ownerDb.select({ id: user.id, name: user.name, email: user.email }).from(user).where(inArray(user.id, want));
  return new Map(rows.map((r) => [r.id, r.name || r.email]));
}

type Row = Pick<Item, keyof typeof itemCols>;
async function decorate(ctx: Ctx, rows: Row[]) {
  const names = await userNames(rows.map((r) => r.holderUserId));
  const devIds = rows.map((r) => r.deviceId).filter((x): x is string => !!x);
  const astIds = rows.map((r) => r.assetId).filter((x): x is string => !!x);
  const devs = devIds.length
    ? await db.select({ id: devices.id, devEui: devices.dev_eui, gatewayId: devices.gateway_id, serial: devices.serial_number, model: devices.device_model }).from(devices).where(and(eq(devices.organization_id, ctx.orgId), inArray(devices.id, devIds)))
    : [];
  const asts = astIds.length ? await db.select({ id: assets.id, name: assets.asset_name }).from(assets).where(and(eq(assets.organization_id, ctx.orgId), inArray(assets.id, astIds))) : [];
  const devMap = new Map(devs.map((d) => [d.id, { id: d.id, label: d.devEui ?? d.gatewayId ?? d.serial ?? d.id.slice(0, 8), model: d.model }]));
  const astMap = new Map(asts.map((a) => [a.id, a.name]));
  const now = Date.now();
  return rows.map((r) => ({
    ...r,
    holder: r.holderUserId ? (names.get(r.holderUserId) ?? null) : (r.holderName ?? null),
    device: r.deviceId ? (devMap.get(r.deviceId) ?? null) : null,
    assetName: r.assetId ? (astMap.get(r.assetId) ?? null) : null,
    overdue: r.status === "in_use" && !!r.dueAt && r.dueAt.getTime() < now,
    canEdit: canEdit(ctx, r.teamId),
  }));
}

async function loadItem(ctx: Ctx, id: string) {
  if (!UUID.test(id)) return null;
  const [row] = await db.select().from(items).where(and(eq(items.organizationId, ctx.orgId), eq(items.id, id)));
  if (!row || !canSee(ctx, row.teamId)) return null;
  if (ctx.slice && !ctx.slice.includes(row.teamId ?? "")) return null;
  return row;
}

// Where a registry device is mounted (its asset) -- what a device-linked item's "installed on" follows (D81).
async function deviceMount(deviceId: string): Promise<string | null | undefined> {
  const [d] = await db.select({ assetId: devices.asset_id }).from(devices).where(eq(devices.id, deviceId));
  return d ? d.assetId : undefined;
}

async function nextCode(tx: typeof db, orgId: string): Promise<string> {
  await tx.insert(settings).values({ organizationId: orgId }).onConflictDoNothing();
  for (let i = 0; i < 1000; i++) {
    const [s] = await tx
      .update(settings)
      .set({ nextSeq: sql`${settings.nextSeq} + 1`, updatedAt: new Date() })
      .where(eq(settings.organizationId, orgId))
      .returning({ prefix: settings.codePrefix, digits: settings.codeDigits, seq: settings.nextSeq });
    const code = formatCode(s!.prefix, s!.digits, s!.seq - 1);
    const [taken] = await tx.select({ id: items.id }).from(items).where(and(eq(items.organizationId, orgId), eq(items.code, code)));
    if (!taken) return code;
  }
  throw new Error("no free inventory number");
}

// Checks that ids the caller passes belong to this org (and, for a location, that the caller may use it).
async function checkRefs(ctx: Ctx, b: { teamId?: string | null; locationId?: string | null; deviceId?: string | null; assetId?: string | null }): Promise<string | null> {
  if (b.teamId) {
    const [tm] = await db.select({ id: projects.id }).from(projects).where(and(eq(projects.organizationId, ctx.orgId), eq(projects.id, b.teamId)));
    if (!tm) return "unknown team";
  }
  if (b.locationId) {
    const [l] = await db.select({ teamId: locations.teamId }).from(locations).where(and(eq(locations.organizationId, ctx.orgId), eq(locations.id, b.locationId)));
    if (!l) return "unknown location";
    if (!canSee(ctx, l.teamId)) return "unknown location";
  }
  if (b.deviceId) {
    const [d] = await db.select({ id: devices.id }).from(devices).where(and(eq(devices.organization_id, ctx.orgId), eq(devices.id, b.deviceId)));
    if (!d) return "unknown device";
  }
  if (b.assetId) {
    const [a] = await db.select({ id: assets.id }).from(assets).where(and(eq(assets.organization_id, ctx.orgId), eq(assets.id, b.assetId)));
    if (!a) return "unknown asset";
  }
  return null;
}

// ------------------------------------------------------------------ actions
// Who may do what: members check out / return / move / audit what they see; editors (org admins,
// the team's leads) also install, send to maintenance, retire, mark lost/found.
const MEMBER_ACTIONS = ["check_out", "return", "move", "audit"] as const;
const EDITOR_ACTIONS = ["install", "maintenance", "retire", "lost", "found"] as const;
export const ACTIONS = [...MEMBER_ACTIONS, ...EDITOR_ACTIONS] as const;
export type Action = (typeof ACTIONS)[number];

type ActionBody = { kind: Action; locationId?: string | null; holderUserId?: string | null; holderName?: string | null; dueAt?: string | null; assetId?: string | null; note?: string | null };

// The item's next state for an action, or an error. Pure: tested in test/inventory.test.ts.
export function applyAction(
  item: Pick<Item, "status" | "locationId" | "holderUserId" | "holderName" | "dueAt" | "assetId">,
  b: ActionBody,
  me: string,
  editor: boolean,
): { patch: Partial<Item>; toStatus: ItemStatus } | { error: string; status: number } {
  if ((EDITOR_ACTIONS as readonly string[]).includes(b.kind) && !editor) return { error: "only org owners/admins and the team's leads can do that", status: 403 };
  const s = item.status;
  const due = b.dueAt ? new Date(b.dueAt) : null;
  if (due && Number.isNaN(due.getTime())) return { error: "bad due date", status: 400 };
  const gone = s === "retired" || s === "lost";
  switch (b.kind) {
    case "check_out": {
      if (s !== "in_stock") return { error: `can't check out an item that is ${s}`, status: 409 };
      // Members check out to themselves; editors may lend to anyone (a user or a name).
      const holderUserId = editor ? (b.holderUserId ?? (b.holderName ? null : me)) : me;
      const holderName = holderUserId ? null : (b.holderName?.trim() || null);
      if (!holderUserId && !holderName) return { error: "who takes it?", status: 400 };
      return { patch: { status: "in_use", holderUserId, holderName, dueAt: due }, toStatus: "in_use" };
    }
    case "return":
      if (s !== "in_use" && s !== "maintenance" && s !== "installed") return { error: `nothing to return: the item is ${s}`, status: 409 };
      if (s === "in_use" && !editor && item.holderUserId !== me) return { error: "only its holder or an editor can return it", status: 403 };
      return { patch: { status: "in_stock", holderUserId: null, holderName: null, dueAt: null, assetId: null, ...(b.locationId !== undefined ? { locationId: b.locationId } : {}) }, toStatus: "in_stock" };
    case "move":
      if (gone) return { error: `the item is ${s}`, status: 409 };
      if (!b.locationId) return { error: "where to?", status: 400 };
      return { patch: { locationId: b.locationId }, toStatus: s };
    case "audit":
      return { patch: b.locationId ? { locationId: b.locationId } : {}, toStatus: s };
    case "install":
      if (gone) return { error: `the item is ${s}`, status: 409 };
      if (!b.assetId) return { error: "installed on which asset?", status: 400 };
      return { patch: { status: "installed", assetId: b.assetId, holderUserId: null, holderName: null, dueAt: null }, toStatus: "installed" };
    case "maintenance":
      if (gone) return { error: `the item is ${s}`, status: 409 };
      return { patch: { status: "maintenance", holderUserId: null, holderName: b.holderName?.trim() || null, dueAt: due }, toStatus: "maintenance" };
    case "retire":
      return { patch: { status: "retired", holderUserId: null, holderName: null, dueAt: null }, toStatus: "retired" };
    case "lost":
      if (s === "retired") return { error: "the item is retired", status: 409 };
      return { patch: { status: "lost", dueAt: null }, toStatus: "lost" };
    case "found":
      if (s !== "lost") return { error: "the item isn't lost", status: 409 };
      return { patch: { status: "in_stock", holderUserId: null, holderName: null, ...(b.locationId !== undefined ? { locationId: b.locationId } : {}) }, toStatus: "in_stock" };
  }
}

// ------------------------------------------------------------------ bodies
const itemFields = {
  name: t.Optional(t.String({ minLength: 1, maxLength: 200 })),
  code: t.Optional(t.Union([t.String({ maxLength: 64 }), t.Null()])),
  teamId: t.Optional(t.Union([t.String({ format: "uuid" }), t.Null()])),
  category: t.Optional(t.Union([t.String({ maxLength: 80 }), t.Null()])),
  manufacturer: t.Optional(t.Union([t.String({ maxLength: 120 }), t.Null()])),
  model: t.Optional(t.Union([t.String({ maxLength: 120 }), t.Null()])),
  serialNumber: t.Optional(t.Union([t.String({ maxLength: 120 }), t.Null()])),
  rfidEpc: t.Optional(t.Union([t.String({ maxLength: 80 }), t.Null()])),
  locationId: t.Optional(t.Union([t.String({ format: "uuid" }), t.Null()])),
  deviceId: t.Optional(t.Union([t.String({ format: "uuid" }), t.Null()])),
  acquiredAt: t.Optional(t.Union([t.String({ format: "date" }), t.Null()])),
  value: t.Optional(t.Union([t.Number({ minimum: 0 }), t.Null()])),
  notes: t.Optional(t.Union([t.String({ maxLength: 4000 }), t.Null()])),
};
type ItemBody = { [K in keyof typeof itemFields]?: unknown };

function cleanItem(b: ItemBody): { ok: Partial<Item> } | { error: string } {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(b)) {
    if (v === undefined) continue;
    if (typeof v === "string") out[k] = v.trim() || null;
    else out[k] = v;
  }
  if ("name" in out && !out.name) return { error: "name is required" };
  if (out.rfidEpc) {
    const e = normEpc(out.rfidEpc as string);
    if (!EPC.test(e)) return { error: "the RFID EPC must be 8 to 64 hex digits" };
    out.rfidEpc = e;
  }
  if (out.value !== undefined && out.value !== null) out.value = String(out.value);
  return { ok: out as Partial<Item> };
}

const conflictMsg = (err: unknown) => {
  const c = String((err as { cause?: { constraint?: string; message?: string } })?.cause?.constraint ?? (err as Error)?.message ?? "");
  if (c.includes("code")) return "that inventory number is already used in this organization";
  if (c.includes("rfid")) return "that RFID tag is already on another item";
  if (c.includes("device")) return "that device is already linked to another item";
  return "already exists";
};

// ------------------------------------------------------------------ routes
// D93: a top-level storage spot sits in a place (Smart Buildings); a nested one (a bin on a shelf) inherits its parent's.
async function storagePlaceProblem(orgId: string, parentId: string | null | undefined, placeId: string | null | undefined): Promise<string | null> {
  if (parentId) return placeId ? "a storage spot inside another inherits its place: send parentId or placeId, not both" : null;
  if (!placeId) return "pick the place (Smart Buildings: building, floor, room...) this storage is in";
  const [p] = await db.select({ category: assets.category }).from(assets).where(and(eq(assets.organization_id, orgId), eq(assets.id, placeId)));
  if (!p) return "that place isn't part of this organization";
  if (p.category !== "place") return "storage goes in a place (a building, floor, room or area), not in equipment";
  return null;
}

export const inventoryRoutes = new Elysia()
  .get(
    "/api/orgs/:org/inventory",
    async ({ request, params, query, set }) => {
      const ctx = await access(request, set, params.org, query.team);
      if ("error" in ctx) return ctx;
      const [s] = await db.select().from(settings).where(eq(settings.organizationId, ctx.orgId));
      // team names are Better Auth rows (auth.team): owner pool, filtered to this org
      const teams = await ownerDb.select({ id: projects.id, slug: projects.slug, name: team.name }).from(projects).innerJoin(team, eq(team.id, projects.id)).where(eq(projects.organizationId, ctx.orgId)).orderBy(asc(team.name));
      const locs = await db.select().from(locations).where(eq(locations.organizationId, ctx.orgId)).orderBy(asc(locations.name));
      // D93: the place tree (Smart Buildings) for storage and asset pickers, and the org's equipment
      const tree = await db
        .select({ id: assets.id, name: assets.asset_name, kind: assets.asset_type, category: assets.category, parentId: assets.parent_asset_id, ancestors: assets.ancestors, mobile: assets.mobile, teamId: assets.team_id })
        .from(assets)
        .where(and(eq(assets.organization_id, ctx.orgId), inArray(assets.category, ["place", "equipment"])))
        .orderBy(asc(assets.asset_name));
      const vis = visible(ctx);
      const counts = await db
        .select({ status: items.status, n: sql<number>`count(*)::int`, overdue: sql<number>`count(*) filter (where ${items.status} = 'in_use' and ${items.dueAt} < now())::int` })
        .from(items)
        .where(and(eq(items.organizationId, ctx.orgId), vis))
        .groupBy(items.status);
      const r = ctx.rights;
      return {
        settings: { codePrefix: s?.codePrefix ?? "", codeDigits: s?.codeDigits ?? 6, nextSeq: s?.nextSeq ?? 1, numbering: s?.numbering ?? "auto" },
        orgAdmin: r.orgAdmin,
        // teams this user may create items for (null = org stock: admins only)
        editTeams: teams.filter((tm) => r.orgAdmin || r.lead.has(tm.id)).map((tm) => tm.id),
        memberTeams: [...r.member],
        teams: teams.filter((tm) => r.orgAdmin || r.member.has(tm.id)),
        locations: locs.filter((l) => canSee(ctx, l.teamId)).map((l) => ({ ...l, canEdit: canEdit(ctx, l.teamId) })),
        places: tree.filter((x) => x.category === "place"),
        equipment: tree.filter((x) => x.category === "equipment" && canSee(ctx, x.teamId)),
        counts: Object.fromEntries(ITEM_STATUSES.map((st) => [st, counts.find((c) => c.status === st)?.n ?? 0])),
        overdue: counts.reduce((n, c) => n + c.overdue, 0),
        slice: ctx.slice?.[0] ?? null,
        me: ctx.userId,
      };
    },
    { params: t.Object({ org: t.String() }), query: t.Object({ team: t.Optional(t.String()) }) },
  )
  .get(
    "/api/orgs/:org/inventory/items",
    async ({ request, params, query, set }) => {
      const ctx = await access(request, set, params.org, query.slice);
      if ("error" in ctx) return ctx;
      const conds: (SQL | undefined)[] = [eq(items.organizationId, ctx.orgId), visible(ctx)];
      if (query.status && (ITEM_STATUSES as readonly string[]).includes(query.status)) conds.push(eq(items.status, query.status as ItemStatus));
      if (query.team === "org") conds.push(isNull(items.teamId));
      else if (query.team && UUID.test(query.team)) conds.push(eq(items.teamId, query.team));
      if (query.location && UUID.test(query.location)) conds.push(eq(items.locationId, query.location));
      if (query.holder === "me") conds.push(eq(items.holderUserId, ctx.userId));
      if (query.overdue === "1") conds.push(and(eq(items.status, "in_use"), lt(items.dueAt, new Date())));
      const q = query.q?.trim();
      if (q) {
        const like = `%${q.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
        const epc = normEpc(q);
        conds.push(
          or(
            ilike(items.name, like),
            ilike(items.code, like),
            ilike(items.serialNumber, like),
            ilike(items.manufacturer, like),
            ilike(items.model, like),
            ilike(items.category, like),
            EPC.test(epc) ? eq(items.rfidEpc, epc) : undefined,
          ),
        );
      }
      const rows = await db.select(itemCols).from(items).where(and(...conds)).orderBy(desc(items.updatedAt)).limit(500);
      return { items: await decorate(ctx, rows) };
    },
    {
      params: t.Object({ org: t.String() }),
      query: t.Object({ q: t.Optional(t.String()), status: t.Optional(t.String()), team: t.Optional(t.String()), slice: t.Optional(t.String()), location: t.Optional(t.String()), holder: t.Optional(t.String()), overdue: t.Optional(t.String()) }),
    },
  )
  .get(
    "/api/orgs/:org/inventory/items/:id",
    async ({ request, params, set }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      const row = await loadItem(ctx, params.id);
      if (!row) {
        set.status = 404;
        return { error: "not found" };
      }
      const [item] = await decorate(ctx, [row]);
      const hist = await db.select().from(movements).where(eq(movements.itemId, row.id)).orderBy(desc(movements.at)).limit(200);
      const names = await userNames(hist.flatMap((h) => [h.byUserId, h.holderUserId]));
      return {
        item,
        movements: hist.map((h) => ({ ...h, by: h.byUserId ? (names.get(h.byUserId) ?? null) : null, holder: h.holderUserId ? (names.get(h.holderUserId) ?? null) : h.holderName })),
      };
    },
    { params: t.Object({ org: t.String(), id: t.String() }) },
  )
  .get(
    "/api/orgs/:org/inventory/lookup",
    async ({ request, params, query, set }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      const scan = parseScan(query.code);
      let rows;
      if ("id" in scan) rows = await db.select(itemCols).from(items).where(and(eq(items.organizationId, ctx.orgId), eq(items.id, scan.id), visible(ctx)));
      else {
        const epc = normEpc(scan.text);
        rows = await db
          .select(itemCols)
          .from(items)
          .where(and(eq(items.organizationId, ctx.orgId), visible(ctx), or(sql`lower(${items.code}) = lower(${scan.text})`, eq(items.serialNumber, scan.text), EPC.test(epc) ? eq(items.rfidEpc, epc) : undefined)))
          .limit(20);
      }
      return { items: await decorate(ctx, rows) };
    },
    { params: t.Object({ org: t.String() }), query: t.Object({ code: t.String({ minLength: 1, maxLength: 500 }) }) },
  )
  .post(
    "/api/orgs/:org/inventory/items",
    async ({ request, params, body, set }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      const c = cleanItem(body);
      if ("error" in c) {
        set.status = 400;
        return c;
      }
      const v = c.ok;
      if (!v.name) {
        set.status = 400;
        return { error: "name is required" };
      }
      const teamId = v.teamId ?? null;
      if (!canEdit(ctx, teamId)) {
        set.status = 403;
        return { error: teamId ? "only org owners/admins and the team's leads can add its items" : "only org owners/admins can add org stock" };
      }
      const bad = await checkRefs(ctx, v);
      if (bad) {
        set.status = 400;
        return { error: bad };
      }
      const [cfg] = await db.select({ numbering: settings.numbering }).from(settings).where(eq(settings.organizationId, ctx.orgId));
      if (!v.code && cfg?.numbering === "external") {
        set.status = 400;
        return { error: "type or scan the item's number from the asset system" };
      }
      // D88: one way in -- a device (and its item) is registered with "Receive device" (the Devices form), never
      // created here as a plain item: its maker, model and number then come from the catalog and the registration.
      if (v.deviceId || (v.category ?? "").trim().toLowerCase() === "device") {
        set.status = 400;
        return { error: "devices are received with \"Receive device\" (catalog models only); their item is created with them" };
      }
      try {
        const row = await db.transaction(async (tx) => {
          const code = v.code ?? (await nextCode(tx as unknown as typeof db, ctx.orgId));
          const [it] = await tx
            .insert(items)
            .values({ ...v, name: v.name!, code, teamId, organizationId: ctx.orgId, createdBy: ctx.userId })
            .returning();
          await tx.insert(movements).values({ organizationId: ctx.orgId, itemId: it!.id, kind: "created", toStatus: it!.status, toLocationId: it!.locationId, byUserId: ctx.userId });
          return it!;
        });
        set.status = 201;
        return { item: (await decorate(ctx, [row]))[0] };
      } catch (err) {
        if (!isUnique(err)) throw err;
        set.status = 409;
        return { error: conflictMsg(err) };
      }
    },
    { params: t.Object({ org: t.String() }), body: t.Object({ ...itemFields, name: t.String({ minLength: 1, maxLength: 200 }) }) },
  )
  .patch(
    "/api/orgs/:org/inventory/items/:id",
    async ({ request, params, body, set }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      const row = await loadItem(ctx, params.id);
      if (!row) {
        set.status = 404;
        return { error: "not found" };
      }
      const c = cleanItem(body);
      if ("error" in c) {
        set.status = 400;
        return c;
      }
      const v = c.ok;
      if (!canEdit(ctx, row.teamId) || ("teamId" in v && !canEdit(ctx, v.teamId ?? null))) {
        set.status = 403;
        return { error: "only org owners/admins and the team's leads can edit its items" };
      }
      if ("code" in v && !v.code) {
        set.status = 400;
        return { error: "the inventory number can't be empty" };
      }
      // D88: a device's item keeps its device, catalog maker/model, serial and category (change them in Devices)
      if (row.deviceId) {
        const locked = (["deviceId", "manufacturer", "model", "serialNumber", "category"] as const).filter((k) => k in v && String((v as Record<string, unknown>)[k] ?? "") !== String((row as Record<string, unknown>)[k] ?? ""));
        if (locked.length) {
          set.status = 400;
          return { error: `this item is a registered device: ${locked.join(", ")} come from Devices and its catalog model` };
        }
      } else if ("deviceId" in v && v.deviceId) {
        set.status = 400;
        return { error: "an item becomes a device by registering it (\"Receive device\"), or by giving its number to a device" };
      }
      // D93: an equipment asset's item follows its asset: its name, type and where it stands are the asset's
      // (rename it, or move it with "Move" -- PUT /api/registry/v0.1/assets/:id/placement)
      if (row.equipmentId) {
        const locked = (["name", "category", "assetId"] as const).filter((k) => k in v && String((v as Record<string, unknown>)[k] ?? "") !== String((row as Record<string, unknown>)[k] ?? ""));
        if (locked.length) {
          set.status = 400;
          return { error: `this item is an asset: ${locked.join(", ")} follow the asset (rename or move the asset)` };
        }
      }
      // D81/D86: a device-linked item is installed where its device is mounted -- change that with the install
      // action (which installs the device), not by editing the item.
      const deviceId = "deviceId" in v ? (v.deviceId ?? null) : row.deviceId;
      if (deviceId) {
        const mount = (await deviceMount(deviceId)) ?? null;
        if ("assetId" in v && (v.assetId ?? null) !== mount && (v.assetId ?? null) !== row.assetId) {
          set.status = 400;
          return { error: "this item is a registry device: install it with the Install action (it installs the device)" };
        }
        v.assetId = mount;
      }
      const bad = await checkRefs(ctx, v);
      if (bad) {
        set.status = 400;
        return { error: bad };
      }
      try {
        const [it] = await db.transaction(async (tx) => {
          const out = await tx.update(items).set({ ...v, updatedAt: new Date() }).where(eq(items.id, row.id)).returning();
          const fields = Object.keys(v).filter((k) => String((row as Record<string, unknown>)[k] ?? "") !== String((v as Record<string, unknown>)[k] ?? ""));
          if (fields.length)
            await tx.insert(movements).values({
              organizationId: ctx.orgId,
              itemId: row.id,
              kind: "edit",
              fromLocationId: "locationId" in v ? row.locationId : null,
              toLocationId: "locationId" in v ? (v.locationId ?? null) : null,
              note: fields.join(", "),
              byUserId: ctx.userId,
            });
          return out;
        });
        return { item: (await decorate(ctx, [it!]))[0] };
      } catch (err) {
        if (!isUnique(err)) throw err;
        set.status = 409;
        return { error: conflictMsg(err) };
      }
    },
    { params: t.Object({ org: t.String(), id: t.String() }), body: t.Object(itemFields) },
  )
  .delete(
    "/api/orgs/:org/inventory/items/:id",
    async ({ request, params, set }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      const row = await loadItem(ctx, params.id);
      if (!row) {
        set.status = 404;
        return { error: "not found" };
      }
      if (!canEdit(ctx, row.teamId)) {
        set.status = 403;
        return { error: "only org owners/admins and the team's leads can delete its items" };
      }
      await db.delete(items).where(eq(items.id, row.id));
      return { ok: true };
    },
    { params: t.Object({ org: t.String(), id: t.String() }) },
  )
  .post(
    "/api/orgs/:org/inventory/items/:id/actions",
    async ({ request, params, body, set }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      const row = await loadItem(ctx, params.id);
      if (!row) {
        set.status = 404;
        return { error: "not found" };
      }
      const editor = canEdit(ctx, row.teamId);
      const res = applyAction(row, body as ActionBody, ctx.userId, editor);
      if ("error" in res) {
        set.status = res.status;
        return { error: res.error };
      }
      const bad = await checkRefs(ctx, { locationId: body.locationId, assetId: res.patch.assetId });
      if (bad) {
        set.status = 400;
        return { error: bad };
      }
      // D86: a device's item is installed by installing its device -- the database moves the device, closes and
      // opens its installation and updates this item (status, asset, movement) in one step.
      if (row.deviceId && (body.kind === "install" || (body.kind === "return" && row.status === "installed"))) {
        const assetId = body.kind === "install" ? (res.patch.assetId ?? null) : null;
        await db.transaction(async (tx) => {
          await tx.execute(sql`select set_config('zc8.install_by', ${ctx.userId}, true), set_config('zc8.install_note', ${body.note?.trim() || ""}, true)`);
          await tx.update(devices).set({ asset_id: assetId, updated_at: new Date() }).where(and(eq(devices.id, row.deviceId!), eq(devices.organization_id, ctx.orgId)));
        });
        const [it] = await db.select().from(items).where(eq(items.id, row.id));
        return { item: (await decorate(ctx, [it!]))[0] };
      }
      if (res.patch.holderUserId && res.patch.holderUserId !== ctx.userId) {
        const [m] = await ownerDb.select({ id: member.id }).from(member).where(and(eq(member.organizationId, ctx.orgId), eq(member.userId, res.patch.holderUserId)));
        if (!m) {
          set.status = 400;
          return { error: "that person isn't in this organization" };
        }
      }
      const updated = await db.transaction(async (tx) => {
        // Re-check under a row lock: two people checking out the same item at once -> one wins.
        const [cur] = await tx.select().from(items).where(eq(items.id, row.id)).for("update");
        const again = applyAction(cur!, body as ActionBody, ctx.userId, editor);
        if ("error" in again) return again;
        const [it] = await tx.update(items).set({ ...again.patch, updatedAt: new Date() }).where(eq(items.id, row.id)).returning();
        await tx.insert(movements).values({
          organizationId: ctx.orgId,
          itemId: row.id,
          kind: body.kind as MovementKind,
          fromStatus: cur!.status,
          toStatus: again.toStatus,
          fromLocationId: cur!.locationId,
          toLocationId: it!.locationId,
          holderUserId: it!.holderUserId,
          holderName: it!.holderName,
          dueAt: it!.dueAt,
          note: body.note?.trim() || null,
          byUserId: ctx.userId,
        });
        return it!;
      });
      if ("error" in updated) {
        set.status = updated.status;
        return { error: updated.error };
      }
      return { item: (await decorate(ctx, [updated]))[0] };
    },
    {
      params: t.Object({ org: t.String(), id: t.String() }),
      body: t.Object({
        kind: t.Union([t.Literal("check_out"), t.Literal("return"), t.Literal("move"), t.Literal("audit"), t.Literal("install"), t.Literal("maintenance"), t.Literal("retire"), t.Literal("lost"), t.Literal("found")]),
        locationId: t.Optional(t.Union([t.String({ format: "uuid" }), t.Null()])),
        holderUserId: t.Optional(t.Union([t.String({ format: "uuid" }), t.Null()])),
        holderName: t.Optional(t.Union([t.String({ maxLength: 200 }), t.Null()])),
        dueAt: t.Optional(t.Union([t.String(), t.Null()])),
        assetId: t.Optional(t.Union([t.String({ format: "uuid" }), t.Null()])),
        note: t.Optional(t.Union([t.String({ maxLength: 2000 }), t.Null()])),
      }),
    },
  )
  // ---------------------------------------------------------------- D93: new equipment (registerEquipment; its item comes with it)
  .post(
    "/api/orgs/:org/inventory/equipment",
    async ({ request, params, body, set }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      const teamId = body.teamId ?? null;
      if (!canEdit(ctx, teamId)) {
        set.status = 403;
        return { error: teamId ? "only org owners/admins and the team's leads can add its equipment" : "only org owners/admins can add org equipment" };
      }
      try {
        const out = await db.transaction(async (tx) => {
          const a = await registerEquipment(tx, { orgId: ctx.orgId, teamId, name: body.name, type: body.type ?? null, parentId: body.parentId ?? null, mobile: body.mobile ?? false, via: "inventory", createdBy: ctx.userId, note: body.note ?? null });
          const extra: Partial<typeof items.$inferInsert> = {};
          if (body.serialNumber) extra.serialNumber = body.serialNumber.trim();
          if (body.manufacturer) extra.manufacturer = body.manufacturer.trim();
          if (body.model) extra.model = body.model.trim();
          if (body.value !== undefined && body.value !== null) extra.value = String(body.value);
          if (body.acquiredAt) extra.acquiredAt = body.acquiredAt;
          if (body.notes) extra.notes = body.notes;
          if (body.code) extra.code = body.code.trim();
          const [it] = Object.keys(extra).length
            ? await tx.update(items).set({ ...extra, updatedAt: new Date() }).where(eq(items.equipmentId, a.id)).returning()
            : await tx.select().from(items).where(eq(items.equipmentId, a.id));
          return { equipment: a, item: it };
        });
        set.status = 201;
        return out;
      } catch (err) {
        const f = placeFailure(err);
        if (f) {
          set.status = f.status;
          return { error: f.error };
        }
        if (isUnique(err)) {
          set.status = 409;
          return { error: conflictMsg(err) };
        }
        throw err;
      }
    },
    {
      params: t.Object({ org: t.String() }),
      body: t.Object({
        name: t.String({ minLength: 1, maxLength: 120 }),
        type: t.Optional(t.Union([t.String({ maxLength: 60 }), t.Null()])),
        parentId: t.Optional(t.Union([t.String({ format: "uuid" }), t.Null()])),
        mobile: t.Optional(t.Boolean()),
        teamId: t.Optional(t.Union([t.String({ format: "uuid" }), t.Null()])),
        code: t.Optional(t.Union([t.String({ maxLength: 60 }), t.Null()])),
        serialNumber: t.Optional(t.Union([t.String({ maxLength: 120 }), t.Null()])),
        manufacturer: t.Optional(t.Union([t.String({ maxLength: 120 }), t.Null()])),
        model: t.Optional(t.Union([t.String({ maxLength: 120 }), t.Null()])),
        value: t.Optional(t.Union([t.Number({ minimum: 0 }), t.Null()])),
        acquiredAt: t.Optional(t.Union([t.String({ format: "date" }), t.Null()])),
        notes: t.Optional(t.Union([t.String({ maxLength: 4000 }), t.Null()])),
        note: t.Optional(t.Union([t.String({ maxLength: 500 }), t.Null()])),
      }),
    },
  )
  // ---------------------------------------------------------------- storage (D93: cabinets, shelves, bins inside places)
  .post(
    "/api/orgs/:org/inventory/locations",
    async ({ request, params, body, set }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      const teamId = body.teamId ?? null;
      if (!canEdit(ctx, teamId)) {
        set.status = 403;
        return { error: teamId ? "only org owners/admins and the team's leads can add its locations" : "only org owners/admins can add org locations" };
      }
      const bad = (await checkRefs(ctx, { teamId, locationId: body.parentId })) ?? (await storagePlaceProblem(ctx.orgId, body.parentId ?? null, body.placeId ?? null));
      if (bad) {
        set.status = 400;
        return { error: bad };
      }
      try {
        const [l] = await db
          .insert(locations)
          .values({ organizationId: ctx.orgId, teamId, parentId: body.parentId ?? null, placeId: body.parentId ? null : body.placeId!, kind: body.kind ?? "shelf", name: body.name.trim(), code: body.code?.trim() || null })
          .returning();
        set.status = 201;
        return { location: l };
      } catch (err) {
        if (!isUnique(err)) throw err;
        set.status = 409;
        return { error: "that location code is already used" };
      }
    },
    {
      params: t.Object({ org: t.String() }),
      body: t.Object({
        name: t.String({ minLength: 1, maxLength: 120 }),
        code: t.Optional(t.Union([t.String({ maxLength: 40 }), t.Null()])),
        kind: t.Optional(oneOf([...LOCATION_KINDS])),
        parentId: t.Optional(t.Union([t.String({ format: "uuid" }), t.Null()])),
        placeId: t.Optional(t.Union([t.String({ format: "uuid" }), t.Null()])),
        teamId: t.Optional(t.Union([t.String({ format: "uuid" }), t.Null()])),
      }),
    },
  )
  .patch(
    "/api/orgs/:org/inventory/locations/:id",
    async ({ request, params, body, set }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      const [l] = await db.select().from(locations).where(and(eq(locations.organizationId, ctx.orgId), eq(locations.id, params.id)));
      if (!l || !canSee(ctx, l.teamId)) {
        set.status = 404;
        return { error: "not found" };
      }
      if (!canEdit(ctx, l.teamId)) {
        set.status = 403;
        return { error: "only org owners/admins and the team's leads can edit this location" };
      }
      if (body.parentId === l.id) {
        set.status = 400;
        return { error: "a storage spot can't be inside itself" };
      }
      if (body.parentId !== undefined || body.placeId !== undefined) {
        const parentId = body.parentId !== undefined ? body.parentId : l.parentId;
        const placeId = body.placeId !== undefined ? body.placeId : l.placeId;
        const bad = await storagePlaceProblem(ctx.orgId, parentId, parentId ? null : placeId);
        if (bad) {
          set.status = 400;
          return { error: bad };
        }
      }
      try {
        const [out] = await db
          .update(locations)
          .set({
            ...(body.name !== undefined ? { name: body.name.trim() } : {}),
            ...(body.code !== undefined ? { code: body.code?.trim() || null } : {}),
            ...(body.kind !== undefined ? { kind: body.kind } : {}),
            ...(body.parentId !== undefined ? { parentId: body.parentId, ...(body.parentId ? { placeId: null } : {}) } : {}),
            ...(body.placeId !== undefined && !(body.parentId ?? l.parentId) ? { placeId: body.placeId } : {}),
          })
          .where(eq(locations.id, l.id))
          .returning();
        return { location: out };
      } catch (err) {
        if (!isUnique(err)) throw err;
        set.status = 409;
        return { error: "that location code is already used" };
      }
    },
    {
      params: t.Object({ org: t.String(), id: t.String({ format: "uuid" }) }),
      body: t.Object({
        name: t.Optional(t.String({ minLength: 1, maxLength: 120 })),
        code: t.Optional(t.Union([t.String({ maxLength: 40 }), t.Null()])),
        kind: t.Optional(oneOf([...LOCATION_KINDS])),
        parentId: t.Optional(t.Union([t.String({ format: "uuid" }), t.Null()])),
        placeId: t.Optional(t.Union([t.String({ format: "uuid" }), t.Null()])),
      }),
    },
  )
  .delete(
    "/api/orgs/:org/inventory/locations/:id",
    async ({ request, params, set }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      const [l] = await db.select().from(locations).where(and(eq(locations.organizationId, ctx.orgId), eq(locations.id, params.id)));
      if (!l || !canSee(ctx, l.teamId)) {
        set.status = 404;
        return { error: "not found" };
      }
      if (!canEdit(ctx, l.teamId)) {
        set.status = 403;
        return { error: "only org owners/admins and the team's leads can delete this location" };
      }
      const [used] = await db.select({ n: sql<number>`count(*)::int` }).from(items).where(eq(items.locationId, l.id));
      if (used && used.n > 0) {
        set.status = 409;
        return { error: `${used.n} items are kept here: move them first` };
      }
      await db.delete(locations).where(eq(locations.id, l.id));
      return { ok: true };
    },
    { params: t.Object({ org: t.String(), id: t.String({ format: "uuid" }) }) },
  )
  // ---------------------------------------------------------------- settings + pickers
  .put(
    "/api/orgs/:org/inventory/settings",
    async ({ request, params, body, set }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      if (!ctx.rights.orgAdmin) {
        set.status = 403;
        return { error: "only org owners/admins can change the numbering" };
      }
      const v = { codePrefix: body.codePrefix.trim(), codeDigits: body.codeDigits, nextSeq: body.nextSeq, ...(body.numbering ? { numbering: body.numbering } : {}), updatedAt: new Date() };
      await db.insert(settings).values({ organizationId: ctx.orgId, ...v }).onConflictDoUpdate({ target: settings.organizationId, set: v });
      return { settings: v, example: formatCode(v.codePrefix, v.codeDigits, v.nextSeq) };
    },
    {
      params: t.Object({ org: t.String() }),
      body: t.Object({ codePrefix: t.String({ maxLength: 20, pattern: "^[A-Za-z0-9._/-]*$" }), codeDigits: t.Integer({ minimum: 1, maximum: 12 }), nextSeq: t.Integer({ minimum: 1 }), numbering: t.Optional(oneOf(["auto", "external"])) }),
    },
  )
  .get(
    "/api/orgs/:org/inventory/people",
    async ({ request, params, set }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      // org members (auth tables: owner pool, filtered to this org)
      const rows = await ownerDb.select({ id: user.id, name: user.name, email: user.email }).from(member).innerJoin(user, eq(user.id, member.userId)).where(eq(member.organizationId, ctx.orgId)).orderBy(asc(user.name));
      return { people: rows.map((r) => ({ id: r.id, name: r.name || r.email })) };
    },
    { params: t.Object({ org: t.String() }) },
  )
  .get(
    "/api/orgs/:org/inventory/devices",
    async ({ request, params, set }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      const linked = db.select({ id: items.deviceId }).from(items).where(and(eq(items.organizationId, ctx.orgId), sql`${items.deviceId} is not null`));
      const rows = await db
        .select({ id: devices.id, devEui: devices.dev_eui, gatewayId: devices.gateway_id, serial: devices.serial_number, model: devices.device_model, kind: devices.kind })
        .from(devices)
        .where(and(eq(devices.organization_id, ctx.orgId), sql`${devices.id} not in (${linked})`))
        .limit(2000);
      return { devices: rows.map((d) => ({ id: d.id, label: d.devEui ?? d.gatewayId ?? d.serial ?? d.id.slice(0, 8), model: d.model, kind: d.kind, serial: d.serial })) };
    },
    { params: t.Object({ org: t.String() }) },
  )
  .get(
    "/api/orgs/:org/inventory/assets",
    async ({ request, params, set }) => {
      const ctx = await access(request, set, params.org);
      if ("error" in ctx) return ctx;
      const rows = await db.select({ id: assets.id, name: assets.asset_name, type: assets.asset_type }).from(assets).where(eq(assets.organization_id, ctx.orgId)).orderBy(asc(assets.asset_name)).limit(5000);
      return { assets: rows };
    },
    { params: t.Object({ org: t.String() }) },
  )
  // ---------------------------------------------------------------- QR link
  .get(
    "/api/inventory/resolve/:id",
    async ({ request, params, set }) => {
      if (!HEX32.test(params.id)) {
        set.status = 404;
        return { error: "not found" };
      }
      const id = dashed(params.id);
      // Which org the item lives in -- a deliberate cross-org read of one column (the QR carries only
      // the id); access is then checked in that org like any other request.
      const [row] = await ownerDb.select({ org: items.organizationId }).from(items).where(eq(items.id, id));
      if (!row) {
        set.status = 404;
        return { error: "not found" };
      }
      const [o] = await ownerDb.select({ slug: organization.slug }).from(organization).where(eq(organization.id, row.org));
      if (!o) {
        set.status = 404;
        return { error: "not found" };
      }
      const ctx = await access(request, set, o.slug);
      if ("error" in ctx) return ctx;
      const it = await loadItem(ctx, id);
      if (!it) {
        set.status = 404;
        return { error: "not found" };
      }
      return { org: o.slug, id };
    },
    { params: t.Object({ id: t.String() }) },
  );
