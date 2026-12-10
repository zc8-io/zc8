// SRE app (DECISIONS.md D56): one page that says what is up, down, failing or waiting --
//
//   GET /api/orgs/:org/sre   org owners/admins (+ platform admins), app "sre" installed
//
// Two parts, computed on each request (cheap reads, no new state):
//   checks    this org's connections: network servers (sync, MQTT logins, events), LoRaWAN gateways,
//             video gateways, players, aircraft, commands/downlinks, alert rules, report deliveries,
//             domains, and devices with no reading in 24 h (NATS KV LAST)
//   platform  platform admins only (it spans every tenant): the services Prometheus scrapes
//             (up/down + version), JetStream consumer backlog, and this API's own Postgres/NATS
// Every check is { state: ok | warn | error | off, detail, link } -- "off" = not in use / normal idle.
import { Elysia, t } from "elysia";
import { sql } from "drizzle-orm";
import { db, ownerDb } from "../db/client";
import { requireOrgAdmin } from "../access/org-admin";
import { resolveAccess, isDenied } from "../access/guard";
import { natsAvailable, natsConnection } from "../lib/nats";
import { lastSeenOf } from "../live/last";
import { prom } from "./platform-health";
import { setting } from "../settings/store";

export type CheckState = "ok" | "warn" | "error" | "off";
// subject = a name from the data (server, gateway, device); what / detail.k = message keys the web
// translates (sre.what.* / sre.detail.*), detail.v = their values (raw error text goes in v.text).
export type Detail = { k: string; v?: Record<string, string | number> };
export type Check = { id: string; group: string; subject: string | null; what: string; state: CheckState; detail: Detail; at: number | null; link?: string };
const D = (k: string, v?: Record<string, string | number>): Detail => (v ? { k, v } : { k });

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const ms = (d: unknown) => (d ? new Date(d as string).getTime() : null);
const ago = (t: number | null, now: number) => (t === null ? null : now - t);
const rows = async <T>(q: ReturnType<typeof sql>) => (await db.execute(q)) as unknown as T[];

type ServerRow = { id: string; name: string; provider: string; mqtt_auth: string; mqtt_url: string | null; zl1: boolean; last_sync_at: string | null; last_error: string | null; events_seen_at: string | null; mqtt_seen_at: string | null; mqtt_conn_error: string | null };
type AppRow = { server_id: string; name: string; mqtt_seen_at: string | null; mqtt_conn_error: string | null; mqtt_cert_expires_at: string | null; mqtt_cert_error: string | null };

async function networkServers(org: string, now: number): Promise<Check[]> {
  const link = `/${org}/admin?tab=integrations`;
  const servers = await rows<ServerRow>(sql`select id, name, provider, mqtt_auth, mqtt_url, mqtt_token_sha256 is not null as zl1, last_sync_at, last_error, events_seen_at, mqtt_seen_at, mqtt_conn_error from lns.servers order by name`);
  const apps = await rows<AppRow>(sql`select server_id, name, mqtt_seen_at, mqtt_conn_error, mqtt_cert_expires_at, mqtt_cert_error from lns.applications where mqtt_cert is not null or mqtt_cert_error is not null order by name`);
  const out: Check[] = [];
  const c = (id: string, subject: string, what: string, at: number | null, state: CheckState, detail: Detail): Check => ({ id, group: "network", subject, what, at, link, state, detail });
  for (const s of servers) {
    const sync = ms(s.last_sync_at);
    out.push(
      s.last_error ? c(`lns-sync-${s.id}`, s.name, "apiSync", sync, "error", D("raw", { text: s.last_error }))
      : sync === null ? c(`lns-sync-${s.id}`, s.name, "apiSync", sync, "warn", D("neverSynced"))
      : ago(sync, now)! > 45 * MIN ? c(`lns-sync-${s.id}`, s.name, "apiSync", sync, "warn", D("syncStale"))
      : c(`lns-sync-${s.id}`, s.name, "apiSync", sync, "ok", D("apiReachable")),
    );
    // How uplinks arrive: one MQTT login for the server, a certificate per application, or zc8's own broker (zl1_).
    if (s.mqtt_auth === "certificates" && s.provider !== "thingpark") {
      for (const a of apps.filter((x) => x.server_id === s.id)) {
        const exp = ms(a.mqtt_cert_expires_at);
        const seen = ms(a.mqtt_seen_at);
        const id = `lns-app-${s.id}-${a.name}`;
        const subject = `${s.name} · ${a.name}`;
        out.push(
          a.mqtt_cert_error ? c(id, subject, "mqttApp", seen, "error", D("certError", { text: a.mqtt_cert_error }))
          : a.mqtt_conn_error ? c(id, subject, "mqttApp", seen, "error", D("raw", { text: a.mqtt_conn_error }))
          : seen === null ? c(id, subject, "mqttApp", seen, "warn", D("notConnectedYet"))
          : exp !== null && exp - now < 21 * DAY ? c(id, subject, "mqttApp", seen, "warn", D("certExpires", { date: new Date(exp).toISOString().slice(0, 10) }))
          : c(id, subject, "mqttApp", seen, "ok", D("connected")),
        );
      }
    } else if (s.mqtt_url) {
      const seen = ms(s.mqtt_seen_at);
      const id = `lns-mqtt-${s.id}`;
      out.push(
        s.mqtt_conn_error ? c(id, s.name, "mqtt", seen, "error", D("raw", { text: s.mqtt_conn_error }))
        : seen === null ? c(id, s.name, "mqtt", seen, "warn", D("noConnectionYet", { url: s.mqtt_url }))
        : c(id, s.name, "mqtt", seen, "ok", D("connectedTo", { url: s.mqtt_url })),
      );
    } else if (!s.zl1) {
      out.push(c(`lns-mqtt-${s.id}`, s.name, "uplinks", null, "warn", D("noUplinkPath")));
    }
    const ev = ms(s.events_seen_at);
    const id = `lns-events-${s.id}`;
    out.push(
      ev === null ? c(id, s.name, "uplinksReceived", ev, "warn", D("noUplinkYet"))
      : ago(ev, now)! > 2 * HOUR ? c(id, s.name, "uplinksReceived", ev, "warn", D("noUplink2h"))
      : c(id, s.name, "uplinksReceived", ev, "ok", D("receiving")),
    );
  }
  return out;
}

async function gateways(org: string, now: number): Promise<Check[]> {
  const list = await rows<{ id: string; gateway_id: string; name: string; state: string; last_seen_at: string | null; linked: boolean; server: string }>(
    sql`select g.id, g.gateway_id, g.name, g.state, g.last_seen_at, g.registry_device_id is not null as linked, s.name as server from lns.gateways g join lns.servers s on s.id = g.server_id order by g.name`,
  );
  return list.map((g) => {
    const seen = ms(g.last_seen_at);
    const online = g.state === "online";
    // Offline and not registered in zc8 (or silent for 30 days): a gateway nobody counts on here.
    const idle = !online && (!g.linked || (seen !== null && ago(seen, now)! > 30 * DAY));
    return {
      id: `gw-${g.id}`, group: "gateways", subject: `${g.name} (${g.gateway_id}) · ${g.server}`, what: "gateway", at: seen, link: `/${org}/admin?tab=integrations`,
      state: online ? "ok" : idle ? "off" : "error",
      detail: D(online ? "online" : idle ? (g.linked ? "offline30d" : "offlineUnregistered") : "offline"),
    } as Check;
  });
}

async function videoGateways(org: string, now: number): Promise<Check[]> {
  const list = await rows<{ id: string; name: string; enabled: boolean; last_seen_at: string | null; status: { error?: string | null } | null }>(sql`select id, name, enabled, last_seen_at, status from tv.agents order by name`);
  return list.map((g) => {
    const seen = ms(g.last_seen_at);
    const st: Pick<Check, "state" | "detail"> = !g.enabled ? { state: "off", detail: D("disabled") } : g.status?.error ? { state: "error", detail: D("raw", { text: g.status.error }) } : seen === null ? { state: "warn", detail: D("agentNever") } : ago(seen, now)! > 3 * MIN ? { state: "error", detail: D("agentSilent") } : { state: "ok", detail: D("agentConnected") };
    return { id: `media-${g.id}`, group: "video", subject: g.name, what: "videoGateway", at: seen, link: `/${org}/admin?tab=agents`, ...st };
  });
}

// Managed sites (D84): offline, a failing container, data waiting too long, a full disk, a failed update,
// behind the latest release. Owners/admins see their org's sites (platform-run ones included).
async function sites(org: string, now: number): Promise<Check[]> {
  const list = (await ownerDb.execute(sql`
    select s.id, s.name, s.enabled, s.public_key is not null as enrolled, s.agent_state, s.last_seen_at, s.agent_version, s.status,
           (select u.error from sites.updates u where u.site_id = s.id and u.state in ('failed', 'rolled_back') and u.finished_at > now() - interval '7 days' order by u.finished_at desc limit 1) as update_error
      from sites.sites s join auth.organization o on o.id = s.organization_id
     where o.slug = ${org} order by s.name`)) as unknown as { id: string; name: string; enabled: boolean; enrolled: boolean; agent_state: string | null; last_seen_at: string | null; agent_version: string | null; status: { sre?: { failing?: string[] }; backlog?: { oldestS?: number | null; pending?: number }; host?: { diskPct?: number } } | null; update_error: string | null }[];
  void now;
  return list.map((s) => {
    const st = s.status ?? {};
    const failing = st.sre?.failing ?? [];
    const oldest = st.backlog?.oldestS ?? 0;
    const disk = st.host?.diskPct ?? 0;
    const r: Pick<Check, "state" | "detail"> = !s.enabled
      ? { state: "off", detail: D("disabled") }
      : !s.enrolled
        ? { state: "warn", detail: D("siteNotEnrolled") }
        : s.agent_state !== "online"
          ? { state: "error", detail: D("offline") }
          : failing.length
            ? { state: "error", detail: D("siteFailing", { text: failing.join(", ") }) }
            : disk >= 90
              ? { state: "error", detail: D("siteDisk", { n: Math.round(disk) }) }
              : oldest > 3600
                ? { state: "warn", detail: D("siteBacklog", { n: st.backlog?.pending ?? 0, h: Math.round(oldest / 3600) }) }
                : s.update_error
                  ? { state: "warn", detail: D("siteUpdateFailed", { text: s.update_error.slice(0, 200) }) }
                  : { state: "ok", detail: D("siteOk", { v: s.agent_version ?? "?" }) };
    return { id: `site-${s.id}`, group: "sites", subject: s.name, what: "site", at: ms(s.last_seen_at), link: `/${org}/admin?tab=sites`, ...r } as Check;
  });
}

// Output services (InfluxDB, webhooks, MQTT): services/output/* run each active one under its own
// NATS identity (transport.service_credentials, D1); without one it never starts.
async function outputs(org: string): Promise<Check[]> {
  const list = await rows<{ id: string; name: string; service_type: string; is_active: boolean; cred: boolean | null }>(
    sql`select s.id, s.name, s.service_type, s.is_active, c.active as cred from transport.services s left join transport.service_credentials c on c.service_id = s.id where s.service_type like 'output.%' order by s.name`,
  );
  return list.map((o) => ({
    id: `out-${o.id}`, group: "outputs", subject: `${o.name} (${o.service_type.replace("output.", "")})`, what: "output", at: null, link: `/${org}/admin?tab=integrations`,
    ...(!o.is_active ? { state: "off", detail: D("disabled") } : o.cred === null ? { state: "error", detail: D("noIdentity") } : !o.cred ? { state: "error", detail: D("identityRevoked") } : { state: "ok", detail: D("identityOk") }),
  }) as Check);
}

// InfluxDB 3 servers (D79): the org's own, as last checked (on save, "Test", and every list in
// Integrations). Owner-only table (the admin tokens): read with ownerDb, filtered by the org explicitly.
async function influxServers(org: string): Promise<Check[]> {
  const list = (await ownerDb.execute(
    sql`select i.id, i.name, i.ok, i.error, i.checked_at, i.manage from transport.influx_instances i join auth.organization o on o.id = i.organization_id where o.slug = ${org} order by i.name`,
  )) as unknown as { id: string; name: string; ok: boolean | null; error: string | null; checked_at: string | null; manage: boolean }[];
  return list.map((i) => ({
    id: `influx-${i.id}`, group: "outputs", subject: `${i.name} (InfluxDB 3)`, what: "influx", at: ms(i.checked_at), link: `/${org}/admin?tab=integrations`,
    ...(i.ok === null ? { state: "warn", detail: D("influxNever") } : i.ok ? { state: "ok", detail: D("reachable") } : { state: "error", detail: D("raw", { text: i.error ?? "" }) }),
  }) as Check);
}

// EV chargers (D60): connected to the CSMS, or not; a connector in fault.
async function evChargers(org: string, now: number): Promise<Check[]> {
  const list = await rows<{ id: string; name: string; connected_at: string | null; last_seen_at: string | null; faults: string | null }>(
    sql`select c.id, c.name, c.connected_at, c.last_seen_at,
          (select string_agg(coalesce(k.error_code, 'Faulted'), ', ') from ev.connectors k where k.charger_id = c.id and k.status = 'Faulted') as faults
        from ev.chargers c order by c.name`,
  );
  return list.map((c) => {
    const seen = ms(c.last_seen_at);
    const st: Pick<Check, "state" | "detail"> = c.faults ? { state: "error", detail: D("chargerFault", { text: c.faults }) } : c.connected_at ? { state: "ok", detail: D("connected") } : seen === null ? { state: "warn", detail: D("neverConnected") } : { state: "error", detail: D("disconnected") };
    void now;
    return { id: `ev-${c.id}`, group: "chargers", subject: c.name, what: "charger", at: seen, link: `/${org}/ev?tab=manage`, ...st };
  });
}

async function players(org: string): Promise<Check[]> {
  const list = await rows<{ id: string; name: string; paired_at: string | null; agent_state: string | null; agent_seen_at: string | null; last_seen_at: string | null }>(sql`select id, name, paired_at, agent_state, agent_seen_at, last_seen_at from kiosk.players order by name`);
  return list.map((d) => {
    const seen = ms(d.agent_seen_at) ?? ms(d.last_seen_at);
    const st: Pick<Check, "state" | "detail"> = !d.paired_at ? { state: "warn", detail: D("notPaired") } : d.agent_state === "offline" ? { state: "error", detail: D("offline") } : d.agent_state === "online" ? { state: "ok", detail: D("online") } : { state: "off", detail: D("browserOnly") };
    return { id: `display-${d.id}`, group: "players", subject: d.name, what: "player", at: seen, link: `/${org}/kiosk`, ...st };
  });
}

async function aircraft(org: string): Promise<Check[]> {
  const list = await rows<{ id: string; name: string; paired: boolean; online_at: string | null; last_seen_at: string | null }>(sql`select id, name, mqtt_token_sha256 is not null as paired, online_at, last_seen_at from drones.aircraft order by name`);
  return list.map((a) => ({
    id: `aircraft-${a.id}`, group: "drones", subject: a.name, what: "aircraft", at: ms(a.last_seen_at), link: `/${org}/drones?aircraft=${a.id}`,
    ...(!a.paired ? { state: "warn", detail: D("rcNotPaired") } : a.online_at ? { state: "ok", detail: D("online") } : { state: "off", detail: D("offlineIdle") }),
  }) as Check);
}

async function failures(org: string): Promise<Check[]> {
  const [c] = await rows<{ cmds: number; jobs: number; downlinks: number; rules: number; reports: number; domains: number }>(sql`select
    (select count(*)::int from public.commands where status in ('failed', 'expired') and issued_at > now() - interval '24 hours') as cmds,
    (select count(*)::int from lns.command_jobs where status = 'failed' and updated_at > now() - interval '24 hours') as jobs,
    (select count(*)::int from lns.downlinks where status in ('failed', 'expired') and created_at > now() - interval '24 hours') as downlinks,
    (select count(*)::int from alerts.rules where enabled and last_error is not null) as rules,
    (select count(*)::int from reports.deliveries where not ok and sent_at > now() - interval '7 days') as reports,
    (select count(*)::int from projects.org_domains where last_check_error is not null) as domains`);
  const n = c!;
  const one = (id: string, group: string, count: number, bad: CheckState, link: string): Check => ({ id, group, subject: null, what: id, at: null, link, state: count ? bad : "ok", detail: count ? D(`${id}Bad`, { n: count }) : D("none") });
  return [
    one("cmdFailed", "commands", n.cmds, "warn", `/${org}/devices`),
    one("jobsFailed", "commands", n.jobs, "warn", `/${org}/devices`),
    one("downlinksFailed", "commands", n.downlinks, "warn", `/${org}/devices`),
    one("alertRules", "automation", n.rules, "error", `/${org}/alerts`),
    one("reportDeliveries", "automation", n.reports, "warn", `/${org}/reports`),
    one("domains", "automation", n.domains, "warn", `/${org}/admin?tab=domains`),
  ];
}

const deviceLabel = (d: { serial_number: string | null; dev_eui: string | null; gateway_id: string | null; device_model: string; id: string }) =>
  `${d.device_model} ${d.serial_number || d.dev_eui || d.gateway_id || d.id.slice(-8)}`;

async function silentDevices(org: string, now: number): Promise<Check[]> {
  const list = await rows<{ id: string; device_model: string; serial_number: string | null; dev_eui: string | null; gateway_id: string | null }>(
    sql`select id, device_model, serial_number, dev_eui, gateway_id from public.devices where allow and kind = 'end_device' order by device_model`,
  );
  const seen = await lastSeenOf(org, list.map((d) => d.id));
  const link = `/${org}/devices`;
  if (seen === null) return [{ id: "devices-silent", group: "devices", subject: null, what: "devicesReporting", at: null, link, state: "off", detail: D("noNats") }];
  const silent = list.filter((d) => {
    const t = seen.get(d.id);
    return t === undefined || now - t > DAY;
  });
  const out: Check[] = [{ id: "devices-silent", group: "devices", subject: null, what: "devicesReporting", at: null, link, state: silent.length ? "warn" : "ok", detail: D("reporting", { n: list.length - silent.length, total: list.length }) }];
  for (const d of silent.slice(0, 50)) {
    const t = seen.get(d.id) ?? null;
    out.push({ id: `dev-${d.id}`, group: "devices", subject: deviceLabel(d), what: "device", at: t, link, state: "warn", detail: D(t === null ? "noReadingYet" : "silent24h") });
  }
  return out;
}

type Target = { job: string; instance: string; up: boolean; version: string | null };
async function platform(now: number) {
  const self: Check[] = [];
  try {
    await db.execute(sql`select 1`);
    self.push({ id: "api-pg", group: "services", subject: "apps/api", what: "postgres", at: now, state: "ok", detail: D("reachable") });
  } catch (err) {
    self.push({ id: "api-pg", group: "services", subject: "apps/api", what: "postgres", at: null, state: "error", detail: D("raw", { text: (err as Error).message }) });
  }
  if (!natsAvailable()) self.push({ id: "api-nats", group: "services", subject: "apps/api", what: "nats", at: null, state: "off", detail: D("notConfigured") });
  else
    try {
      const nc = await natsConnection();
      const rtt = await nc.rtt();
      self.push({ id: "api-nats", group: "services", subject: "apps/api", what: "nats", at: now, state: "ok", detail: D("rtt", { ms: Math.round(rtt) }) });
    } catch (err) {
      self.push({ id: "api-nats", group: "services", subject: "apps/api", what: "nats", at: null, state: "error", detail: D("raw", { text: (err as Error).message }) });
    }
  const base = setting("monitoring.prometheusUrl");
  if (!base) return { configured: false as const, self };
  try {
    type V = { metric: Record<string, string>; value: [number, string] }[];
    const [up, builds, lag] = await Promise.all([
      prom<V>(base, "/api/v1/query", { query: "up" }),
      prom<V>(base, "/api/v1/query", { query: "zc8_build_info" }),
      prom<V>(base, "/api/v1/query", { query: "sum by (stream_name, consumer_name) (jetstream_consumer_num_pending)" }).catch(() => [] as V),
    ]);
    const targets: Target[] = up
      .map((u) => ({ job: u.metric.job ?? "?", instance: u.metric.instance ?? "?", up: u.value[1] === "1", version: builds.find((b) => b.metric.instance === u.metric.instance)?.metric.version ?? null }))
      .sort((a, b) => a.job.localeCompare(b.job) || a.instance.localeCompare(b.instance));
    const consumers = lag
      .map((l) => ({ stream: l.metric.stream_name ?? "?", consumer: l.metric.consumer_name ?? "?", pending: Number(l.value[1]) }))
      .filter((c) => Number.isFinite(c.pending))
      .sort((a, b) => b.pending - a.pending);
    return { configured: true as const, self, targets, consumers };
  } catch (err) {
    return { configured: true as const, self, error: `Prometheus unreachable: ${(err as Error).message}` };
  }
}

// The whole report for one org (the caller has bound the request to that org: RLS, D7).
export async function sreReport(org: string, platformAdmin: boolean) {
  const now = Date.now();
  // One failing group never hides the others.
  const safe = async (group: string, f: () => Promise<Check[]>): Promise<Check[]> => {
    try {
      return await f();
    } catch (err) {
      return [{ id: `${group}-check`, group, subject: null, what: "check", at: null, state: "error", detail: D("raw", { text: (err as Error).message }) }];
    }
  };
  const parts = await Promise.all([
    safe("network", () => networkServers(org, now)),
    safe("gateways", () => gateways(org, now)),
    safe("video", () => videoGateways(org, now)),
    safe("outputs", () => outputs(org)),
    safe("influx", () => influxServers(org)),
    safe("chargers", () => evChargers(org, now)),
    safe("players", () => players(org)),
    safe("sites", () => sites(org, now)),
    safe("drones", () => aircraft(org)),
    safe("commands", () => failures(org)),
    safe("devices", () => silentDevices(org, now)),
  ]);
  return { at: now, checks: parts.flat(), platform: platformAdmin ? await platform(now) : null };
}

export const sreRoutes = new Elysia().get(
  "/api/orgs/:org/sre",
  async ({ params, request, set }) => {
    const access = await resolveAccess(request, ["sre"], {}, params);
    if (isDenied(access)) {
      set.status = access.status;
      return { error: access.error };
    }
    const ctx = await requireOrgAdmin(request, set, params.org);
    if ("error" in ctx) return ctx;
    return sreReport(ctx.org.slug, ctx.isPlatformAdmin);
  },
  { params: t.Object({ org: t.String() }), detail: { summary: "SRE: what is up, down, failing or waiting (org owners/admins)", tags: ["sre"] } },
);
