// Prometheus metrics for apps/api (DECISIONS.md D52), no dependency: counters, gauges and
// histograms with labels, rendered in the text format at GET /metrics (not routed by the edge or
// the ingress -- only Prometheus inside the network scrapes it).
//
// Label rule: bounded values only -- route *template* (/api/orgs/:org/...), method, status class,
// job name, outcome. Never org, device, user or token ids: cardinality, and Prometheus has no
// tenancy (org-level data stays in the product).
type Labels = Record<string, string>;
const key = (l: Labels) => JSON.stringify(Object.entries(l).sort(([a], [b]) => a.localeCompare(b)));
const esc = (v: string) => v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
const labelText = (l: Labels) => {
  const e = Object.entries(l);
  return e.length ? `{${e.map(([k, v]) => `${k}="${esc(v)}"`).join(",")}}` : "";
};
const num = (v: number) => (Number.isFinite(v) ? String(v) : v > 0 ? "+Inf" : v < 0 ? "-Inf" : "NaN");

interface Metric {
  render(): string;
}
const registry: Metric[] = [];

class Counter implements Metric {
  private values = new Map<string, { labels: Labels; v: number }>();
  constructor(
    readonly name: string,
    readonly help: string,
    readonly type: "counter" | "gauge" = "counter",
  ) {
    registry.push(this);
  }
  inc(labels: Labels = {}, by = 1) {
    const k = key(labels);
    const cur = this.values.get(k);
    if (cur) cur.v += by;
    else this.values.set(k, { labels, v: by });
  }
  set(labels: Labels, v: number) {
    this.values.set(key(labels), { labels, v });
  }
  render() {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} ${this.type}`];
    for (const { labels, v } of this.values.values()) lines.push(`${this.name}${labelText(labels)} ${num(v)}`);
    return lines.join("\n");
  }
}

class GaugeFn implements Metric {
  constructor(
    readonly name: string,
    readonly help: string,
    readonly fn: () => number | { labels: Labels; v: number }[],
  ) {
    registry.push(this);
  }
  render() {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} gauge`];
    const r = this.fn();
    if (typeof r === "number") lines.push(`${this.name} ${num(r)}`);
    else for (const { labels, v } of r) lines.push(`${this.name}${labelText(labels)} ${num(v)}`);
    return lines.join("\n");
  }
}

export const DEFAULT_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30];
class Histogram implements Metric {
  private values = new Map<string, { labels: Labels; counts: number[]; sum: number; n: number }>();
  constructor(
    readonly name: string,
    readonly help: string,
    readonly buckets = DEFAULT_BUCKETS,
  ) {
    registry.push(this);
  }
  observe(labels: Labels, seconds: number) {
    const k = key(labels);
    let s = this.values.get(k);
    if (!s) this.values.set(k, (s = { labels, counts: this.buckets.map(() => 0), sum: 0, n: 0 }));
    this.buckets.forEach((b, i) => {
      if (seconds <= b) s!.counts[i]!++;
    });
    s.sum += seconds;
    s.n++;
  }
  // Time an async call (errors re-thrown, still observed).
  async time<T>(labels: Labels, fn: () => Promise<T>): Promise<T> {
    const t0 = performance.now();
    try {
      return await fn();
    } finally {
      this.observe(labels, (performance.now() - t0) / 1000);
    }
  }
  render() {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} histogram`];
    for (const { labels, counts, sum, n } of this.values.values()) {
      this.buckets.forEach((b, i) => lines.push(`${this.name}_bucket${labelText({ ...labels, le: num(b) })} ${counts[i]}`));
      lines.push(`${this.name}_bucket${labelText({ ...labels, le: "+Inf" })} ${n}`);
      lines.push(`${this.name}_sum${labelText(labels)} ${num(sum)}`, `${this.name}_count${labelText(labels)} ${n}`);
    }
    return lines.join("\n");
  }
}

export const counter = (name: string, help: string) => new Counter(name, help);
export const gauge = (name: string, help: string) => new Counter(name, help, "gauge");
export const gaugeFn = (name: string, help: string, fn: () => number | { labels: Labels; v: number }[]) => new GaugeFn(name, help, fn);
export const histogram = (name: string, help: string, buckets?: number[]) => new Histogram(name, help, buckets);

// ── The API's own metrics ───────────────────────────────────────────────────────────────────────
export const httpRequests = counter("zc8_http_requests_total", "HTTP requests, by route template, method and status class.");
export const httpDuration = histogram("zc8_http_request_duration_seconds", "HTTP request duration, by route template and method.");
export const jobRuns = counter("zc8_job_runs_total", "Background job runs on the leader replica, by job and result.");
export const jobDuration = histogram("zc8_job_duration_seconds", "Background job run duration, by job.", [0.01, 0.1, 0.5, 1, 5, 15, 60, 300]);
export const influxReads = histogram("zc8_influx_read_seconds", "InfluxDB reads through the timeseries layer, by result.");
export const alertFirings = counter("zc8_alert_firings_total", "Alert rules that fired, by mode.");

const started = Date.now();
let loopLag = 0;
// Event-loop lag: how late a 500 ms timer fires (a blocked loop delays every request).
setInterval(() => {
  const t = performance.now();
  setTimeout(() => (loopLag = Math.max(0, performance.now() - t) / 1000), 0);
}, 500).unref?.();
gaugeFn("zc8_event_loop_lag_seconds", "How late the event loop runs a due timer.", () => loopLag);
gaugeFn("process_resident_memory_bytes", "Resident memory.", () => process.memoryUsage().rss);
gaugeFn("zc8_heap_used_bytes", "JavaScript heap in use.", () => process.memoryUsage().heapUsed);
gaugeFn("process_start_time_seconds", "Start time of the process since the epoch, in seconds.", () => Math.floor(started / 1000));

export const statusClass = (s: number) => `${Math.floor(s / 100)}xx`;

export function renderMetrics(extra: Labels = {}): string {
  const build = `# HELP zc8_build_info Build information (always 1).\n# TYPE zc8_build_info gauge\nzc8_build_info${labelText({ service: "api", version: process.env.ZC8_VERSION ?? "dev", runtime: `bun ${Bun.version}`, ...extra })} 1`;
  return [...registry.map((m) => m.render()), build].join("\n") + "\n";
}
