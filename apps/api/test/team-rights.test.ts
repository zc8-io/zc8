// Team rights (src/access/team-rights.ts; DECISIONS.md D35): who edits team-owned rows; and app
// views (src/access/app-view.ts; D43): what a caller sees and may do in an org app. Needs the local database seeded by scripts/seed-auth.ts and
// scripts/seed-teams-d35.ts (the maintenance technician, teams maintenance/dmv/nspi).
import { describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { ownerDb as db } from "../src/db/client";
import { organization, user } from "../src/db/auth/schema";
import { projects } from "../src/db/projects/schema";
import { canEditTeamRow, teamRights, type TeamRights } from "../src/access/team-rights";
import { appView, deviceScope, isDeniedView, itemRights, mayOwn, seesRestricted, type AppView, type Grant } from "../src/access/app-view";
import { canDo, parseGrantScope } from "@zc8/types";
import { energySlices } from "../src/kiosk/spec";
import { SEED_ORG, SEED_TECH_EMAIL } from "../scripts/seed-identity";

const rights = (r: Partial<TeamRights>): TeamRights => ({ service: false, orgAdmin: false, member: new Set(), lead: new Set(), ...r });
const T1 = "01900000-0000-7000-8000-000000000001";
const T2 = "01900000-0000-7000-8000-000000000002";

describe("canEditTeamRow", () => {
  test("owners/admins edit everything, org-owned rows included", () => {
    expect(canEditTeamRow(rights({ orgAdmin: true }), null)).toBe(true);
    expect(canEditTeamRow(rights({ orgAdmin: true }), T1)).toBe(true);
  });
  test("a lead edits their team's rows only", () => {
    const lead = rights({ member: new Set([T1]), lead: new Set([T1]) });
    expect(canEditTeamRow(lead, T1)).toBe(true);
    expect(canEditTeamRow(lead, T2)).toBe(false);
    expect(canEditTeamRow(lead, null)).toBe(false);
  });
  test("a member edits nothing", () => {
    expect(canEditTeamRow(rights({ member: new Set([T1]) }), T1)).toBe(false);
  });
});

describe("energy widget slices", () => {
  test("team ids, 'org' for a widget without a team", () => {
    expect(energySlices({ widgets: [{ type: "energy", title: "a", teamId: T1 }, { type: "energy", title: "b" }, { type: "text", body: "x" }] })).toEqual([T1, "org"]);
  });
});

describe("device scope (D43)", () => {
  const orgDev = { id: "d1", team_id: T1, visibility: "org" };
  const restricted = { id: "d2", team_id: T1, visibility: "team" };
  const unowned = { id: "d3", team_id: null, visibility: "org" };
  test("org devices are everyone's; a team-restricted one only its team's (and admins')", async () => {
    const other = await deviceScope({ orgAdmin: false, member: new Set([T2]), scope: { kind: "org" }, teamId: null });
    expect([orgDev, restricted, unowned].filter((d) => other.sees(d)).map((d) => d.id)).toEqual(["d1", "d3"]);
    const mine = await deviceScope({ orgAdmin: false, member: new Set([T1]), scope: { kind: "org" }, teamId: null });
    expect(mine.sees(restricted)).toBe(true);
    const admin = await deviceScope({ orgAdmin: true, member: new Set(), scope: { kind: "org" }, teamId: null });
    expect(admin.sees(restricted)).toBe(true);
  });
  test("owned = the team's devices; assets = mounted at or below an asset", async () => {
    const owned = await deviceScope({ orgAdmin: false, member: new Set([T2]), scope: { kind: "owned" }, teamId: T2 });
    expect(owned.sees(orgDev)).toBe(false);
    expect(owned.sees({ ...orgDev, team_id: T2 })).toBe(true);
    const bloco = await deviceScope({ orgAdmin: false, member: new Set(), scope: { kind: "assets", ids: ["bloco-h"] }, teamId: T2 });
    expect(bloco.sees(unowned, ["room-1", "floor-1", "bloco-h"])).toBe(true);
    expect(bloco.sees(unowned, ["room-9", "bloco-x"])).toBe(false);
    expect(bloco.sees(restricted, ["bloco-h"])).toBe(false); // still restricted to T1
  });
  test("scope keys differ by what is seen", async () => {
    const a = await deviceScope({ orgAdmin: false, member: new Set([T1]), scope: { kind: "org" }, teamId: null });
    const b = await deviceScope({ orgAdmin: false, member: new Set([T2]), scope: { kind: "org" }, teamId: null });
    expect(a.key).not.toBe(b.key);
  });
});

describe("roles and features (D43)", () => {
  test("viewer < operator < manager < admin", () => {
    expect(canDo("energy", "viewer", "view")).toBe(true);
    expect(canDo("energy", "viewer", "alerts")).toBe(false);
    expect(canDo("energy", "operator", "reports")).toBe(true);
    expect(canDo("energy", "operator", "settings")).toBe(false);
    expect(canDo("energy", "manager", "settings")).toBe(true);
    expect(canDo("testbench", "operator", "manage")).toBe(false);
    expect(canDo("maps", "admin", "anything")).toBe(true);
  });
  test("unknown scopes read as the whole org", () => {
    expect(parseGrantScope(null)).toEqual({ kind: "org" });
    expect(parseGrantScope({ kind: "assets", ids: ["a", 3] })).toEqual({ kind: "assets", ids: ["a"] });
  });
});

describe("app items (D43)", () => {
  // A minimal view: only what itemRights/seesPrivateItem/mayOwn read.
  const view = (o: { orgAdmin?: boolean; member?: string[]; lead?: string[]; grants?: Partial<Grant>[] }) =>
    ({
      orgAdmin: !!o.orgAdmin,
      rights: rights({ orgAdmin: !!o.orgAdmin, member: new Set(o.member ?? []), lead: new Set(o.lead ?? []) }),
      grants: (o.grants ?? []).map((g) => ({ teamId: T2, teamSlug: "t2", app: "testbench", role: "viewer", scope: { kind: "org" }, label: null, ...g })),
    }) as unknown as AppView;
  const bench = { id: "b1", teamId: T1 };
  test("the owning team's members operate, its leads manage", () => {
    expect(itemRights(view({ member: [T1] }), bench)).toEqual({ manage: false, operate: true });
    expect(itemRights(view({ member: [T1], lead: [T1] }), bench)).toEqual({ manage: true, operate: true });
    expect(itemRights(view({ member: [T2] }), bench)).toEqual({ manage: false, operate: false });
  });
  test("grants: operator/manager over the org, the team's items, or picked items", () => {
    expect(itemRights(view({ grants: [{ role: "operator" }] }), bench).operate).toBe(true);
    expect(itemRights(view({ grants: [{ role: "manager", scope: { kind: "items", ids: ["b1"] } }] }), bench).manage).toBe(true);
    expect(itemRights(view({ grants: [{ role: "manager", scope: { kind: "items", ids: ["b9"] } }] }), bench).manage).toBe(false);
    expect(itemRights(view({ grants: [{ role: "manager", scope: { kind: "owned" } }] }), bench).manage).toBe(false); // T2 owns nothing here
    expect(itemRights(view({ grants: [{ role: "viewer" }] }), bench).operate).toBe(false);
  });
  test("team-restricted items (cameras, rigs): like devices, only their team and admins", () => {
    expect(seesRestricted(view({ member: [T2] }), bench)).toBe(false);
    expect(seesRestricted(view({ member: [T1] }), bench)).toBe(true);
    expect(seesRestricted(view({ grants: [{ role: "manager", scope: { kind: "org" } }] }), bench)).toBe(false); // a grant doesn't lift a restriction
    expect(seesRestricted(view({ orgAdmin: true }), bench)).toBe(true);
  });
  test("who may own a new item", () => {
    expect(mayOwn(view({ lead: [T1] }), T1)).toBe(true);
    expect(mayOwn(view({ lead: [T1] }), null)).toBe(false);
    expect(mayOwn(view({ grants: [{ role: "manager", scope: { kind: "org" } }] }), null)).toBe(true);
    expect(mayOwn(view({ member: [T1] }), T1)).toBe(false);
  });
});

const [org] = await db.select().from(organization).where(eq(organization.slug, SEED_ORG));
const [tech] = await db.select().from(user).where(eq(user.email, SEED_TECH_EMAIL));
const team = async (slug: string) => (await db.select({ id: projects.id }).from(projects).where(and(eq(projects.organizationId, org!.id), eq(projects.slug, slug))))[0]?.id;
const seeded = !!org && !!tech && !!(await team("dmv"));

describe.skipIf(!seeded)("app views (seeded database)", () => {
  const access = () => ({ kind: "user" as const, userId: tech!.id, orgId: org!.id, orgSlug: SEED_ORG, role: "member" });

  test("the technician leads nothing and is in maintenance", async () => {
    const r = await teamRights(access());
    expect(r.orgAdmin).toBe(false);
    expect(r.member.has((await team("maintenance"))!)).toBe(true);
  });
  test("the main view is the whole org", async () => {
    const v = await appView(access(), "energy");
    if (isDeniedView(v)) throw new Error(v.error);
    expect(v.scope).toEqual({ kind: "org" });
    expect(v.team).toBeNull();
  });
  test("maintenance's own view covers the org (it owns no devices; D35 slice migrated)", async () => {
    for (const app of ["energy", "water"] as const) {
      const v = await appView(access(), app, "maintenance");
      if (isDeniedView(v)) throw new Error(v.error);
      expect(v.scope).toEqual({ kind: "org" });
      expect(v.team?.slug).toBe("maintenance");
    }
  });
  test("?team= of a team the caller isn't in is not found", async () => {
    expect(await appView(access(), "energy", "dmv")).toMatchObject({ status: 404 });
  });
  test("owners/admins open any team's view, as admin", async () => {
    const v = await appView({ ...access(), role: "admin" }, "energy", "dmv");
    if (isDeniedView(v)) throw new Error(v.error);
    expect(v.role).toBe("admin");
    expect(v.scope).toEqual({ kind: "owned" }); // DMV owns its meters
  });
});
