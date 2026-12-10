// DJI Pilot 2's side of zc8 (DECISIONS.md D54, phase 2): the HTTPS endpoints of Pilot 2's route library
// ("wayline management", DJI Cloud API Pilot-to-Cloud) and the WebSocket its mission module needs.
// Pilot 2 calls them on the api module's host (`{DJI_API_URL or PUBLIC_URL}/api/dji`, set by the /dji
// page) with X-Auth-Token = the aircraft's zdj1_ credential (the same one its MQTT login uses); the
// workspace is the aircraft's org. Answers use DJI's envelope { code, message, data }.
//
//   GET    /api/dji/wayline/api/v1/workspaces/:ws/waylines                routes this aircraft may fly
//   GET    /api/dji/wayline/api/v1/workspaces/:ws/waylines/:id/url        302 -> a signed KMZ link (10 min)
//   GET    /api/dji/wayline/api/v1/workspaces/:ws/waylines/duplicate-names
//   POST   /api/dji/wayline/api/v1/workspaces/:ws/favorites               ["id", ...]
//   DELETE /api/dji/wayline/api/v1/workspaces/:ws/favorites?id=
//   POST   /api/dji/storage/api/v1/workspaces/:ws/sts                     not offered: routes are made in zc8
//   POST   /api/dji/wayline/api/v1/workspaces/:ws/upload-callback         (idem)
//   GET    /api/dji/files/:id?exp=&sig=                                   the KMZ (signed link, no token)
//   WS     /api/dji/ws?x-auth-token=                                      kept open for Pilot 2's mission module (src/index.ts)
import { Elysia, t } from "elysia";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { and, eq, inArray, isNull, or } from "drizzle-orm";
import { ownerDb } from "../db/client";
import { aircraft, modelCodes, routes, type Aircraft } from "../db/drones/schema";
import { kmz, type Codes } from "../drones/wpml";
import { setting } from "../settings/store";

const ok = (data: unknown = {}) => ({ code: 0, message: "success", data });
const err = (set: { status?: number | string }, status: number, message: string) => ((set.status = status), { code: status, message, data: null });

// zdj1_{aircraft, 32 hex}_{secret} -> the aircraft, if the secret is its current one.
export async function pilotAircraft(token: string | null | undefined): Promise<Aircraft | null> {
  const m = /^zdj1_([0-9a-f]{32})_([A-Za-z0-9_-]{20,})$/.exec(token ?? "");
  if (!m) return null;
  const h = m[1]!;
  const id = `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  // Cross-org by nature: the token names the aircraft; everything below stays in its org.
  const [a] = await ownerDb.select().from(aircraft).where(eq(aircraft.id, id));
  if (!a?.mqttTokenSha256) return null;
  const got = Buffer.from(createHash("sha256").update(m[2]!).digest("hex"));
  const want = Buffer.from(a.mqttTokenSha256);
  return got.length === want.length && timingSafeEqual(got, want) ? a : null;
}

// DJI product keys: "{domain}-{type}-{sub_type}" (0 = aircraft, 1 = payload).
export const droneKey = (c: Pick<Codes, "droneEnum" | "droneSubEnum">) => `0-${c.droneEnum}-${c.droneSubEnum ?? 0}`;
export const payloadKey = (c: Pick<Codes, "payloadEnum">) => (c.payloadEnum != null ? `1-${c.payloadEnum}-0` : null);

// Signed download links (Pilot 2 follows the redirect without its token).
const linkKey = () => createHash("sha256").update(`dji-wayline:${process.env.SECRETS_KEY ?? process.env.BETTER_AUTH_SECRET ?? ""}`).digest();
export function signLink(routeId: string, exp: number) {
  return createHmac("sha256", linkKey()).update(`${routeId}.${exp}`).digest("base64url");
}
export function verifyLink(routeId: string, exp: number, sig: string, now = Date.now()) {
  if (!Number.isFinite(exp) || exp * 1000 < now) return false;
  const a = Buffer.from(signLink(routeId, exp));
  const b = Buffer.from(sig);
  return a.length === b.length && timingSafeEqual(a, b);
}

// The routes an aircraft may fly: its org's, team-less or its own team's, for its model.
async function routesFor(a: Aircraft) {
  return ownerDb
    .select()
    .from(routes)
    .where(and(eq(routes.organizationId, a.organizationId), eq(routes.model, a.model), a.teamId ? or(isNull(routes.teamId), eq(routes.teamId, a.teamId)) : isNull(routes.teamId)));
}
async function codesFor(a: Aircraft) {
  const [c] = await ownerDb.select().from(modelCodes).where(and(eq(modelCodes.organizationId, a.organizationId), eq(modelCodes.model, a.model)));
  return c ?? null;
}

// A query list as Pilot 2 sends it: repeated (?name=a&name=b), bracketed (name[]=a) or comma-separated.
const many = (v: unknown) => (Array.isArray(v) ? v.map(String) : typeof v === "string" ? v.split(",") : []).filter(Boolean);
const qList = (request: Request, key: string) => {
  const p = new URL(request.url).searchParams;
  return [...p.getAll(key), ...p.getAll(`${key}[]`)].flatMap((x) => x.split(",")).filter(Boolean);
};
const wsP = t.Object({ ws: t.String() });
const base = "/api/dji/wayline/api/v1/workspaces/:ws";

async function auth(request: Request, set: { status?: number | string }, ws: string) {
  const a = await pilotAircraft(request.headers.get("x-auth-token"));
  if (!a) return { error: err(set, 401, "invalid token: pair the controller again in zc8") };
  if (a.organizationId !== ws) return { error: err(set, 403, "workspace mismatch") };
  return { a };
}

export const djiPilotRoutes = new Elysia()
  .get(
    `${base}/waylines`,
    async ({ request, set, params, query }) => {
      const r = await auth(request, set, params.ws);
      if ("error" in r) return r.error;
      const codes = await codesFor(r.a);
      // Without the model's codes zc8 can't write a KMZ Pilot 2 accepts: an empty library.
      let list = codes ? (await routesFor(r.a)).filter((x) => x.waypoints.length >= 2) : [];
      const q = query as Record<string, unknown>;
      if (q.favorited === "true") list = list.filter((x) => x.favorited);
      const keys = qList(request, "drone_model_keys");
      if (codes && keys.length && !keys.includes(droneKey(codes))) list = [];
      list.sort((x, y) => y.updatedAt.getTime() - x.updatedAt.getTime());
      const page = Math.max(1, Number(q.page) || 1);
      const size = Math.min(100, Math.max(1, Number(q.page_size) || 10));
      return ok({
        list: list.slice((page - 1) * size, page * size).map((x) => ({
          id: x.id,
          name: x.name,
          drone_model_key: droneKey(codes!),
          payload_model_keys: payloadKey(codes!) ? [payloadKey(codes!)] : [],
          template_types: [0], // waypoint
          action_type: 0,
          favorited: x.favorited,
          update_time: x.updatedAt.getTime(),
          user_name: "zc8",
          start_wayline_point: { start_latitude: x.waypoints[0]!.lat, start_lontitude: x.waypoints[0]!.lng },
        })),
        pagination: { page, page_size: size, total: list.length },
      });
    },
    { params: wsP, detail: { summary: "DJI Pilot 2: route library", tags: ["dji"] } },
  )
  .get(
    `${base}/waylines/duplicate-names`,
    async ({ request, set, params, query }) => {
      const r = await auth(request, set, params.ws);
      if ("error" in r) return r.error;
      const names = new Set(qList(request, "name"));
      return ok((await routesFor(r.a)).map((x) => x.name).filter((n) => names.has(n)));
    },
    { params: wsP, detail: { summary: "DJI Pilot 2: duplicate route names", tags: ["dji"] } },
  )
  .get(
    `${base}/waylines/:id/url`,
    async ({ request, set, params }) => {
      const r = await auth(request, set, params.ws);
      if ("error" in r) return r.error;
      const route = (await routesFor(r.a)).find((x) => x.id === params.id);
      if (!route) return err(set, 404, "route not found");
      const exp = Math.floor(Date.now() / 1000) + 600;
      const origin = (setting("dji.apiUrl") || new URL(request.url).origin).replace(/\/$/, "");
      return Response.redirect(`${origin}/api/dji/files/${route.id}?exp=${exp}&sig=${signLink(route.id, exp)}`, 302);
    },
    { params: t.Object({ ws: t.String(), id: t.String({ format: "uuid" }) }), detail: { summary: "DJI Pilot 2: route download link", tags: ["dji"] } },
  )
  .get(
    "/api/dji/files/:id",
    async ({ set, params, query }) => {
      if (!verifyLink(params.id, Number(query.exp), query.sig)) return err(set, 403, "link expired");
      const [route] = await ownerDb.select().from(routes).where(eq(routes.id, params.id));
      if (!route) return err(set, 404, "route not found");
      const [codes] = await ownerDb.select().from(modelCodes).where(and(eq(modelCodes.organizationId, route.organizationId), eq(modelCodes.model, route.model)));
      if (!codes) return err(set, 409, "the aircraft model's DJI codes aren't known yet");
      const name = route.name.replace(/[^\w.-]+/g, "_").slice(0, 60) || "route";
      return new Response(Buffer.from(kmz(route, codes, "zc8")), { headers: { "content-type": "application/vnd.google-earth.kmz", "content-disposition": `attachment; filename="${name}.kmz"` } });
    },
    { params: t.Object({ id: t.String({ format: "uuid" }) }), query: t.Object({ exp: t.String(), sig: t.String({ maxLength: 64 }) }), detail: { summary: "A route's KMZ (signed link)", tags: ["dji"] } },
  )
  .post(
    `${base}/favorites`,
    async ({ request, set, params, body }) => {
      const r = await auth(request, set, params.ws);
      if ("error" in r) return r.error;
      const ids = new Set((await routesFor(r.a)).map((x) => x.id));
      const want = many(body).filter((id) => ids.has(id));
      if (want.length) await ownerDb.update(routes).set({ favorited: true }).where(inArray(routes.id, want));
      return ok({ id: want });
    },
    { params: wsP, detail: { summary: "DJI Pilot 2: star routes", tags: ["dji"] } },
  )
  .delete(
    `${base}/favorites`,
    async ({ request, set, params, query }) => {
      const r = await auth(request, set, params.ws);
      if ("error" in r) return r.error;
      const ids = new Set((await routesFor(r.a)).map((x) => x.id));
      const want = qList(request, "id").filter((id) => ids.has(id));
      if (want.length) await ownerDb.update(routes).set({ favorited: false }).where(inArray(routes.id, want));
      return ok(null);
    },
    { params: wsP, detail: { summary: "DJI Pilot 2: unstar routes", tags: ["dji"] } },
  )
  .post(
    "/api/dji/storage/api/v1/workspaces/:ws/sts",
    async ({ set }) => err(set, 501, "uploading routes from Pilot 2 isn't offered: draw them in zc8 (Drones > Routes)"),
    { params: wsP, detail: { summary: "DJI Pilot 2: upload credentials (not offered)", tags: ["dji"] } },
  )
  .post(
    `${base}/upload-callback`,
    async ({ set }) => err(set, 501, "uploading routes from Pilot 2 isn't offered: draw them in zc8 (Drones > Routes)"),
    { params: wsP, detail: { summary: "DJI Pilot 2: upload report (not offered)", tags: ["dji"] } },
  );

// Pilot 2's mission module needs its ws module connected; zc8 pushes nothing yet (Pilot 2 pulls the
// route library over HTTPS). The API serves with Bun.serve (tenant scope, src/index.ts), so this
// upgrade happens there, not through Elysia: unknown tokens get 401 before any upgrade.
export const DJI_WS_PATH = "/api/dji/ws";
export async function djiWsUpgrade(request: Request, server: { upgrade: (r: Request) => boolean }): Promise<Response | undefined> {
  const a = await pilotAircraft(new URL(request.url).searchParams.get("x-auth-token") ?? request.headers.get("x-auth-token"));
  if (!a) return new Response("invalid token", { status: 401 });
  return server.upgrade(request) ? undefined : new Response("expected a WebSocket upgrade", { status: 400 });
}
export const djiWebSocket = {
  message() {
    /* heartbeats etc.: nothing to answer */
  },
};
