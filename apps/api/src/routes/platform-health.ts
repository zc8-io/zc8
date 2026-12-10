// Platform health (DECISIONS.md D52) -- zc8 operators only (user.role "admin"):
//
//   GET /api/platform/health?range=1h|6h|24h|7d   scrape targets (up/down), versions, and the
//                                                 curated charts below, from Prometheus
//
// The browser never sends PromQL: the queries are this fixed list (no injection, bounded cost).
// PROMETHEUS_URL = any Prometheus-compatible query API (Prometheus, VictoriaMetrics); unset -> the
// page explains how to enable monitoring.
import { Elysia, t } from "elysia";
import { requirePlatformAdmin } from "./platform";
import { oneOf } from "../lib/one-of";
import { setting } from "../settings/store";

export const HEALTH_QUERIES = {
  apiRps: { group: "api", unit: "req/s", q: "sum(rate(zc8_http_requests_total[5m]))" },
  apiErrors: { group: "api", unit: "req/s", q: 'sum(rate(zc8_http_requests_total{status="5xx"}[5m]))' },
  apiP95: { group: "api", unit: "s", q: "histogram_quantile(0.95, sum by (le) (rate(zc8_http_request_duration_seconds_bucket[5m])))" },
  apiLoopLag: { group: "api", unit: "s", q: "max by (instance) (zc8_event_loop_lag_seconds)" },
  influxP95: { group: "api", unit: "s", q: "histogram_quantile(0.95, sum by (le) (rate(zc8_influx_read_seconds_bucket[5m])))" },
  jobErrors: { group: "api", unit: "runs", q: 'sum by (job) (increase(zc8_job_runs_total{result="error"}[1h]))' },
  parserRate: { group: "pipeline", unit: "msg/s", q: "sum by (outcome) (rate(zc8_parser_messages_total[5m]))" },
  parserLag: { group: "pipeline", unit: "msgs", q: 'sum by (consumer_name) (jetstream_consumer_num_pending{consumer_name=~"parser|dispatcher|out-.*"})' },
  outputPoints: { group: "pipeline", unit: "pts/s", q: "sum(rate(zc8_output_points_written_total[5m]))" },
  outputErrors: { group: "pipeline", unit: "err/s", q: "sum(rate(zc8_output_write_errors_total[5m]))" },
  lnsEvents: { group: "pipeline", unit: "ev/s", q: "sum by (kind) (rate(zc8_lns_events_total[5m]))" },
  commands: { group: "pipeline", unit: "cmd/s", q: "sum by (status) (rate(zc8_dispatcher_commands_total[5m]))" },
  auth: { group: "nats", unit: "req/s", q: "sum by (result) (rate(zc8_auth_requests_total[5m]))" },
  natsConnections: { group: "nats", unit: "conns", q: "sum by (server_id) (gnatsd_varz_connections)" },
  memory: { group: "resources", unit: "bytes", q: "sum by (service) (process_resident_memory_bytes or go_memstats_sys_bytes)" },
} as const;
export type HealthKey = keyof typeof HEALTH_QUERIES;

const RANGES = { "1h": [3600, 30], "6h": [6 * 3600, 120], "24h": [86400, 600], "7d": [7 * 86400, 3600] } as const;

type PromVector = { metric: Record<string, string>; value: [number, string] }[];
type PromMatrix = { metric: Record<string, string>; values: [number, string][] }[];

export async function prom<T>(base: string, path: string, params: Record<string, string>): Promise<T> {
  const res = await fetch(`${base.replace(/\/$/, "")}${path}?${new URLSearchParams(params)}`, { signal: AbortSignal.timeout(8000) });
  const body = (await res.json().catch(() => null)) as { status?: string; data?: { result: T }; error?: string } | null;
  if (!res.ok || body?.status !== "success") throw new Error(body?.error ?? `prometheus ${res.status}`);
  return body.data!.result;
}

// A series' name: its labels other than the ones every series carries.
const seriesName = (m: Record<string, string>) =>
  Object.entries(m)
    .filter(([k]) => k !== "__name__" && k !== "job")
    .map(([, v]) => v)
    .join(" · ") || "total";

export const platformHealthRoutes = new Elysia().get(
  "/api/platform/health",
  async ({ request, set, query }) => {
    const ctx = await requirePlatformAdmin(request, set);
    if ("error" in ctx) return ctx;
    const base = setting("monitoring.prometheusUrl");
    if (!base) return { configured: false as const };
    const [span, step] = RANGES[query.range ?? "6h"];
    const end = Math.floor(Date.now() / 1000);
    const start = end - span;
    try {
      const [up, builds] = await Promise.all([
        prom<PromVector>(base, "/api/v1/query", { query: "up" }),
        prom<PromVector>(base, "/api/v1/query", { query: "zc8_build_info" }),
      ]);
      const series = Object.fromEntries(
        await Promise.all(
          (Object.keys(HEALTH_QUERIES) as HealthKey[]).map(async (k) => {
            try {
              const m = await prom<PromMatrix>(base, "/api/v1/query_range", { query: HEALTH_QUERIES[k].q, start: String(start), end: String(end), step: String(step) });
              return [k, { unit: HEALTH_QUERIES[k].unit, group: HEALTH_QUERIES[k].group, series: m.map((s) => ({ name: seriesName(s.metric), points: s.values.map(([t, v]) => [t * 1000, Number(v)] as [number, number]).filter(([, v]) => Number.isFinite(v)) })) }];
            } catch (err) {
              return [k, { unit: HEALTH_QUERIES[k].unit, group: HEALTH_QUERIES[k].group, series: [], error: (err as Error).message }];
            }
          }),
        ),
      );
      return {
        configured: true as const,
        at: end * 1000,
        targets: up
          .map((u) => ({
            job: u.metric.job ?? "?",
            instance: u.metric.instance ?? "?",
            up: u.value[1] === "1",
            version: builds.find((b) => b.metric.instance === u.metric.instance)?.metric.version ?? null,
          }))
          .sort((a, b) => a.job.localeCompare(b.job) || a.instance.localeCompare(b.instance)),
        series,
      };
    } catch (err) {
      set.status = 502;
      return { configured: true as const, error: `Prometheus unreachable: ${(err as Error).message}` };
    }
  },
  { query: t.Object({ range: t.Optional(oneOf(["1h", "6h", "24h", "7d"] as const)) }), detail: { summary: "Platform health from Prometheus (platform admins)", tags: ["platform"] } },
);
