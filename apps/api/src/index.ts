import { Elysia } from "elysia";
import { cors } from "@elysiajs/cors";
import { openapi } from "@elysiajs/openapi";
import { sql } from "drizzle-orm";
import { ownerDb } from "./db/client";
import { httpDuration, httpRequests, renderMetrics, statusClass } from "./lib/metrics";
import { config } from "./config";
import { timeseries } from "./routes/timeseries";
import { registry } from "./routes/registry";
import { energyRoutes } from "./routes/energy";
import { waterRoutes } from "./routes/water";
import { restaurantRoutes } from "./routes/restaurant";
import { reportsRoutes } from "./routes/reports";
import { safetyRoutes } from "./routes/safety";
import { maps } from "./routes/maps";
import { natsRoutes } from "./routes/nats";
import { publicRoutes } from "./routes/public";
import { auth } from "./lib/auth";
import { meRoutes } from "./routes/me";
import { deviceRoutes } from "./routes/devices";
import { adminRoutes } from "./routes/admin";
import { adminDeviceRoutes } from "./routes/admin-devices";
import { adminIntegrationRoutes } from "./routes/admin-integrations";
import { adminKioskRoutes } from "./routes/admin-kiosk";
import { kioskRoutes } from "./routes/kiosk";
import { shareRoutes } from "./routes/shares";
import { platformRoutes } from "./routes/platform";
import { platformHealthRoutes } from "./routes/platform-health";
import { orgRequestRoutes } from "./routes/org-requests";
import { domainRoutes } from "./routes/domains";
import { billingRoutes } from "./routes/billing";
import { alertRoutes } from "./routes/alerts";
import { reportBuilderRoutes } from "./routes/report-builder";
import { energyCenterRoutes } from "./routes/energy-center";
import { appViewRoutes } from "./routes/app-view";
import { waterCenterRoutes } from "./routes/water-center";
import { flowRoutes } from "./routes/flows";
import { raceRoutes } from "./routes/race";
import { tvRoutes } from "./routes/tvs";
import { videoDeviceRoutes } from "./routes/video-devices";
import { manufacturingRoutes } from "./routes/manufacturing";
import { weblabRoutes } from "./routes/weblab";
import { tvAgentRoutes } from "./routes/tv-agents";
import { testbenchRoutes } from "./routes/testbench";
import { siteRoutes } from "./routes/site";
import { buildingsRoutes } from "./routes/buildings";
import { buildingsRoomsRoutes } from "./routes/buildings-rooms";
import { inventoryRoutes } from "./routes/inventory";
import { facilitiesRoutes } from "./routes/facilities";
import { irrigationRoutes } from "./routes/irrigation";
import { droneRoutes } from "./routes/drones";
import { sreRoutes } from "./routes/sre";
import { groupRoutes } from "./routes/groups";
import { evRoutes } from "./routes/ev";
import { DJI_WS_PATH, djiPilotRoutes, djiWebSocket, djiWsUpgrade } from "./routes/dji-pilot";
import { mapLayerRoutes } from "./routes/map-layers";
import { lnsRoutes } from "./routes/lns";
import { influxRoutes } from "./routes/influx";
import { storageRoutesApi } from "./routes/storage";
import { agentRoutes } from "./routes/agents";
import { sitesRoutes } from "./routes/sites";
import { agentReleaseRoutes } from "./routes/agent-releases";
import { siteLocalRoutes } from "./routes/site-local";
import { pmRoutes } from "./routes/pm";
import "./pm/sync";
import { deviceCommandRoutes } from "./routes/device-commands";
import { apiV1Routes } from "./routes/api-v1";
import { lakeRoutes } from "./routes/lake";
import { lakeExportRoutes } from "./routes/lake-exports";
import { adminApiKeyRoutes } from "./routes/admin-api-keys";
import "./lns/sync";
import "./registry/activation";
import "./lns/engine";
import { startPlayerAgentBridge } from "./kiosk/agent";
import { startZctvBridge } from "./tv/agent";
import { startSitesBridge } from "./sites/agent";
// Background jobs (one replica runs them -- src/jobs/leader.ts); importing registers them.
import { startJobs } from "./jobs/leader";
import "./alerts/scheduled";
import "./alerts/live";
import "./reports/scheduler";
import "./rollups/job";
import "./billing/stripe-usage";
import "./rollups/late";
import { isTrustedOrigin } from "./domains/origins";
import { isDeveloperOrigin } from "./access/dev-tokens";
import { requestScope } from "./db/client";
import { assertRls } from "./db/rls-check";
import { adminLoginRoutes } from "./routes/admin-login";
import { announceSetup, setupRoutes } from "./routes/setup";
import "./settings/sync";
import { setting } from "./settings/store";

// apps/web (a different origin in dev, e.g. localhost:3000 vs this API's 3333) calls
// /api/auth/* with `credentials: "include"` so Better Auth's session cookie round-trips --
// that needs an explicit, non-wildcard Access-Control-Allow-Origin plus
// Access-Control-Allow-Credentials, which bare cors() defaults don't set.

// Runtime config for the browser - deliberately NOT a build-time-inlined VITE_* var: a Google Maps
// key baked into apps/web's bundle couldn't change without a rebuild; here it is a plain env var
// (a k8s Secret/ConfigMap edit + restart). apps/web reads it once at startup (src/lib/config.ts).
const runtimeConfig = () => ({
  googleMapsApiKey: setting("maps.googleApiKey") ?? "",
  googleMapId: setting("maps.googleMapId") ?? "DEMO_MAP_ID",
});

// Request timing for /metrics (D52): start per request, recorded once the response is sent, by
// route template (never the concrete path: ids would explode the series count).
const reqStart = new WeakMap<Request, number>();

const app = new Elysia()
  .onRequest(({ request }) => {
    reqStart.set(request, performance.now());
  })
  .onAfterResponse({ as: "global" }, ({ request, route, set }) => {
    const t0 = reqStart.get(request);
    if (t0 === undefined || route === "/metrics") return;
    const status = typeof set.status === "number" ? set.status : 200;
    const labels = { route: route || "unmatched", method: request.method };
    httpRequests.inc({ ...labels, status: statusClass(status) });
    httpDuration.observe(labels, (performance.now() - t0) / 1000);
  })
  // Unhandled errors: log the underlying cause (drizzle wraps the Postgres error), keep the default
  // response. Validation/404 errors are client mistakes, not worth a log line.
  .onError({ as: "global" }, ({ code, error, request }) => {
    if (code === "VALIDATION" || code === "NOT_FOUND" || code === "PARSE") return;
    const e = error as { message?: string; cause?: { message?: string } };
    console.error(`[error] ${request.method} ${new URL(request.url).pathname}: ${e.cause?.message ?? e.message ?? String(error)}`);
  })
  // From the old standalone the earlier standalone web app API - every route below this point used to be
  // CORS-enabled by this same plugin there; the registry/timeseries routes above never needed
  // it (same-origin query builder UI, no browser cross-origin calls), so this stays scoped to
  // just the ported routes rather than applied globally.
  // WEB_ORIGIN plus verified white-label hosts (src/domains/origins.ts, DECISIONS.md D17).
  // + /api/v1 for browser apps (D90): the origins their publishable keys allow.
  .use(
    cors({
      origin: (request) => {
        const o = request.headers.get("origin");
        return isTrustedOrigin(o) || (new URL(request.url).pathname.startsWith("/api/v1/") && isDeveloperOrigin(o));
      },
      credentials: true,
    }),
  )
  // Better Auth owns everything under /api/auth/* (sign-in, sign-up, session, organization/
  // team endpoints via the organization plugin) -- see src/lib/auth.ts. Mounted path-less
  // (not .mount("/api/auth", ...)) deliberately: Elysia's path-form strips the mount prefix
  // before calling the handler, but better-auth's own handler expects the *full* URL
  // (including its own basePath, "/api/auth" by default) since it does that same stripping
  // itself internally -- the path-form double-strips and every request 404s, confirmed by
  // testing POST /api/auth/sign-up/email directly. The path-less form forwards the untouched
  // request, letting better-auth's own basePath matching do the (single) strip.
  .mount(auth.handler)
  .get("/api/config", runtimeConfig)
  .get("/api/health", () => ({ status: "ok", timestamp: new Date().toISOString() }))
  // Static, dependency-free query builder UI — reads /api/timeseries/:version/_meta at load time
  // to build its form from the live org/domain/resource/tags registry rather than a hardcoded
  // copy, and offers a version picker so it keeps working once a v0.5+ exists alongside v0.4.
  // Path is relative to CWD (same convention as config.ts's infra.json path) rather than
  // import.meta.dir, since the latter needs ESM module output and this project's tsconfig
  // resolves module format from package.json's absent "type" field as CommonJS.
  //
  // Lives at /api/timeseries (not the bare /api umbrella) since it's specifically this product's
  // own tool — /api is reserved as the umbrella entry for whatever else ends up alongside
  // timeseries later (auth, other domains), so it shouldn't be the query builder's permanent
  // address.
  .get("/api/timeseries", () => Bun.file("src/public/index.html"))
  // Device/asset/sensor/bus registry UI — same dependency-free static-page pattern as the query
  // builder above, reading/writing /api/registry/v0.1/... (src/routes/registry.ts).
  .get("/api/registry", () => Bun.file("src/public/registry.html"))
  // Liveness: process is up and can handle HTTP — no external dependency check. A k8s liveness
  // probe should never depend on InfluxDB being reachable; if it did, a transient InfluxDB blip
  // would make every replica fail liveness simultaneously and get restarted in a loop, turning a
  // partial upstream outage into a full self-inflicted one.
  .get("/healthz", () => ({ status: "ok" }))
  // Prometheus (D52). Not routed by the edge/ingress (they expose /api only): scraped in-network.
  .get("/metrics", ({ set }) => {
    set.headers["content-type"] = "text/plain; version=0.0.4; charset=utf-8";
    return renderMetrics();
  })
  // Readiness: config actually loaded successfully (src/config.ts crashes the process on a bad
  // initial infra.json, so this only meaningfully differs from "always ready" in the narrow
  // window before that first load completes). Deliberately still doesn't touch InfluxDB itself,
  // for the same cascading-failure reason as above.
  .get("/readyz", async ({ set }) => {
    const orgCount = Object.keys(config.influxdb.orgs).length;
    if (orgCount === 0) {
      set.status = 503;
      return { status: "not ready", reason: "no orgs configured" };
    }
    // Postgres answers (the API can't serve anything without it); bounded so a hung pool fails fast.
    const db = await Promise.race([ownerDb.execute(sql`select 1`).then(() => null), new Promise<string>((r) => setTimeout(() => r("timeout"), 2000))]).catch((e) => (e as Error).message);
    if (db) {
      set.status = 503;
      return { status: "not ready", reason: `postgres: ${db}` };
    }
    return { status: "ok", orgs: orgCount };
  })
  .use(timeseries)
  .use(registry)
  // Routes written without the /api prefix, served under it -- the only prefix the edge and the k8s
  // ingress route to this API (D48; the root copies are gone, D82).
  .group("/api", (api) => api.use(energyRoutes).use(waterRoutes).use(restaurantRoutes).use(reportsRoutes).use(safetyRoutes).use(maps))
  .use(natsRoutes)
  .use(publicRoutes)
  .use(adminLoginRoutes)
  .use(setupRoutes)
  .use(meRoutes)
  .use(deviceRoutes)
  .use(adminRoutes)
  .use(adminDeviceRoutes)
  .use(adminIntegrationRoutes)
  .use(adminKioskRoutes)
  .use(kioskRoutes)
  .use(shareRoutes)
  .use(platformRoutes)
  .use(platformHealthRoutes)
  .use(orgRequestRoutes)
  .use(domainRoutes)
  .use(billingRoutes)
  .use(alertRoutes)
  .use(reportBuilderRoutes)
  .use(energyCenterRoutes)
  .use(appViewRoutes)
  .use(waterCenterRoutes)
  .use(flowRoutes)
  .use(raceRoutes)
  .use(tvRoutes)
  .use(videoDeviceRoutes)
  .use(manufacturingRoutes)
  .use(weblabRoutes)
  .use(tvAgentRoutes)
  .use(testbenchRoutes)
  .use(inventoryRoutes)
  .use(facilitiesRoutes)
  .use(irrigationRoutes)
  .use(droneRoutes)
  .use(sreRoutes)
  .use(groupRoutes)
  .use(evRoutes)
  .use(djiPilotRoutes)
  .use(siteRoutes)
  .use(buildingsRoutes)
  .use(buildingsRoomsRoutes)
  .use(mapLayerRoutes)
  .use(lnsRoutes)
  .use(influxRoutes)
  .use(storageRoutesApi)
  .use(agentRoutes)
  .use(sitesRoutes)
  .use(agentReleaseRoutes)
  .use(siteLocalRoutes)
  .use(pmRoutes)
  .use(deviceCommandRoutes)
  .use(apiV1Routes)
  .use(lakeRoutes)
  .use(lakeExportRoutes)
  .use(adminApiKeyRoutes)
  .use(
    openapi({
      // Same /api-prefix reasoning as the query builder UI above — the default /openapi path
      // would be unreachable through a proxy that only forwards /api to this service. specPath
      // defaults to `${path}/json`, so this also moves the raw spec to /api/openapi/json.
      path: "/api/openapi",
      // exclude.staticFile defaults to true, and treats any route path containing a "." as a
      // static file request (e.g. /favicon.ico) to exclude from the generated docs — which
      // silently swallowed every one of our routes, since our URL version segment ("v0.4")
      // contains a literal dot. Confirmed via direct source inspection of @elysiajs/openapi
      // (toOpenAPISchema's `route.path.includes(".")` check) after the generated spec came back
      // with only the trivial "/", "/healthz", "/readyz" routes and none of the timeseries ones.
      exclude: { staticFile: false },
      documentation: {
        info: {
          title: "zc8 API",
          version: "1.0.0",
          description: "IoT sensor time series over InfluxDB3. See README.md for the full guide — this is the generated route/schema reference.",
        },
      },
    })
  )
  ;

// Every request runs in its own tenant scope (src/db/client.ts requestScope): once the request's
// org is known, Postgres RLS confines it to that org (DECISIONS.md D7). Bun.serve instead of
// app.listen() so the scope wraps the whole request, hooks included.
await assertRls();
startJobs();
void announceSetup();
void startPlayerAgentBridge();
void startZctvBridge();
void startSitesBridge();
const server = Bun.serve({
  port: Number(process.env.PORT ?? 3333),
  // Bun closes a connection after 10 s without bytes by default: a slow report or a cold history
  // read was cut off as a network error ("000") instead of answering. Long reads should still be
  // made fast (aggregates, caches); this keeps the slow ones from failing outright. Max 255.
  idleTimeout: 120,
  fetch: (request, srv) => (new URL(request.url).pathname === DJI_WS_PATH ? djiWsUpgrade(request, srv) : requestScope(() => app.handle(request))),
  // The one WebSocket served here: DJI Pilot 2's ws module (src/routes/dji-pilot.ts).
  websocket: djiWebSocket,
});

console.log(`🦊 Elysia is running at ${server.hostname}:${server.port}`);

// k8s sends SIGTERM before killing a pod (rolling deploy, scale-down, node drain) — without this,
// in-flight requests get cut off mid-response instead of finishing. app.stop() (no `true` arg)
// stops accepting new connections but lets existing ones complete.
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, async () => {
    console.log(`[shutdown] received ${signal}, draining in-flight requests...`);
    await server.stop();
    process.exit(0);
  });
}
