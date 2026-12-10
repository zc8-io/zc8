import { useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronRight, Database, Download, Loader2, Play } from "lucide-react";
import { API_URL, apiFetch } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { fmtNumber, t } from "@/i18n";

// Data analysis (D89-D91): SQL over the org's data lake. apps/api runs every query on views already filtered to
// this org (src/lake/sql.ts) and meters bytes scanned and downloaded against the plan (src/billing/usage.ts).

type View = { name: string; about: string; columns: { name: string; type: string }[] };
type Result = { columns: string[]; rows: Record<string, unknown>[]; truncated: boolean; bytesScanned: number; rowsScanned: number; ms: number };
type Usage = { month: string; plan: string; used: Record<string, number>; allowance: Record<string, number>; charged: string[]; configured: boolean };

const EXAMPLES: { key: string; sql: string }[] = [
  {
    key: "dailyAverages",
    sql: `-- daily average of each sensor type over the last 30 days, with its SI unit
select date_trunc('day', r.time) as day, r.sensor_type, st.unit, avg(r.value_float) as avg, count(*) as readings
from readings r join sensor_types st on st.code = r.sensor_type
where r.time >= now() - interval 30 day and r.value_float is not null
group by all
order by day, r.sensor_type`,
  },
  {
    key: "byAsset",
    sql: `-- readings per asset this month (where each device was installed at the time)
select coalesce(i.asset_name, '(not installed)') as asset, count(*) as readings
from readings r
left join installations i on i.device_id = r.device_id and r.time >= i.installed_at and (i.removed_at is null or r.time < i.removed_at)
where r.time >= date_trunc('month', now())
group by all
order by readings desc`,
  },
  {
    key: "silent",
    sql: `-- devices with no reading in the last 24 hours
select d.id, d.device_model, d.serial_number, max(r.time) as last_reading
from devices d left join readings r on r.device_id = d.id
group by all
having max(r.time) is null or max(r.time) < now() - interval 24 hour
order by last_reading nulls first`,
  },
  {
    key: "hourly",
    sql: `-- hourly min / avg / max of one sensor type (change it) over the last 7 days
select time_bucket(interval 1 hour, time) as hour, device_id, min(value_float) as min, avg(value_float) as avg, max(value_float) as max
from readings
where sensor_type = 'air_temp' and time >= now() - interval 7 day
group by all
order by hour`,
  },
];

const bytes = (n: number) => (n >= 1e9 ? `${fmtNumber(n / 1e9, { maximumFractionDigits: 2 })} GB` : n >= 1e6 ? `${fmtNumber(n / 1e6, { maximumFractionDigits: 1 })} MB` : `${fmtNumber(Math.round(n / 1e3))} kB`);
const SHOWN = 1000;

export function AnalysisApp({ org, initialSql }: { org: string; initialSql?: string }) {
  const base = `${API_URL}/api/orgs/${org}/lake`;
  const [sql, setSql] = useState(initialSql || EXAMPLES[0]!.sql);
  const [running, setRunning] = useState<"json" | "csv" | "parquet" | null>(null);
  const [result, setResult] = useState<Result | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>("readings");
  const editor = useRef<HTMLTextAreaElement>(null);

  const schema = useQuery({
    queryKey: ["lake-schema", org],
    queryFn: async () => {
      const r = await apiFetch(`${base}/schema`);
      const j = await r.json();
      if (!r.ok) throw new Error(j.error ?? r.statusText);
      return j.views as View[];
    },
    retry: false,
  });
  const usage = useQuery({
    queryKey: ["lake-usage", org],
    queryFn: async () => (await (await apiFetch(`${base}/usage`)).json()) as Usage,
  });

  async function run(format: "json" | "csv" | "parquet") {
    setRunning(format);
    setError(null);
    try {
      const r = await apiFetch(`${base}/sql`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sql, format }) });
      if (!r.ok) {
        const j = await r.json().catch(() => ({}));
        setError(j.error ?? `${r.status} ${r.statusText}`);
        return;
      }
      if (format === "json") setResult((await r.json()) as Result);
      else {
        const blob = await r.blob();
        const name = /filename="([^"]+)"/.exec(r.headers.get("content-disposition") ?? "")?.[1] ?? `zc8.${format}`;
        const a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = name;
        a.click();
        URL.revokeObjectURL(a.href);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setRunning(null);
      void usage.refetch();
    }
  }

  const insert = (text: string) => {
    const el = editor.current;
    if (!el) return setSql((s) => s + text);
    const [a, b] = [el.selectionStart, el.selectionEnd];
    setSql((s) => s.slice(0, a) + text + s.slice(b));
    requestAnimationFrame(() => {
      el.focus();
      el.selectionStart = el.selectionEnd = a + text.length;
    });
  };

  const u = usage.data;
  return (
    <div className="flex flex-col gap-4 p-4 lg:p-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-semibold">
            <Database className="size-6" /> {t("apps.analysis")}
          </h1>
          <p className="text-sm text-muted-foreground">{t("analysis.help")}</p>
        </div>
        {u && (
          <div className="flex flex-wrap gap-3 text-xs text-muted-foreground">
            {u.charged.map((m) => {
              const used = u.used[m] ?? 0;
              const max = u.allowance[m];
              const pct = max ? Math.min(100, (used / max) * 100) : null;
              const fmt = m.endsWith("_bytes") ? bytes : (n: number) => fmtNumber(n);
              return (
                <div key={m} className="min-w-40 rounded-md border px-3 py-1.5" title={t("analysis.usageMonth", { month: u.month.slice(0, 7) })}>
                  <div>{t(`analysis.metric.${m.replace(".", "_") as "lake_scan_bytes"}`)}</div>
                  <div className="font-medium text-foreground tabular-nums">
                    {fmt(used)} {max !== undefined ? `/ ${fmt(max)}` : `· ${t("analysis.unlimited")}`}
                  </div>
                  {pct !== null && (
                    <div className="mt-1 h-1 rounded bg-muted">
                      <div className={cn("h-1 rounded", pct >= 100 ? "bg-destructive" : pct >= 80 ? "bg-amber-500" : "bg-primary")} style={{ width: `${pct}%` }} />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {u && !u.configured ? (
        <p className="rounded-md border border-dashed p-6 text-sm text-muted-foreground">{t("analysis.notConfigured")}</p>
      ) : (
        <div className="grid gap-4 lg:grid-cols-[16rem_minmax(0,1fr)]">
          <aside className="rounded-md border text-sm lg:max-h-[70vh] lg:overflow-auto">
            <div className="border-b px-3 py-2 font-medium">{t("analysis.tables")}</div>
            {schema.isLoading && <p className="p-3 text-muted-foreground">…</p>}
            {schema.error && <p className="p-3 text-destructive">{(schema.error as Error).message}</p>}
            {schema.data?.map((v) => (
              <div key={v.name} className="border-b last:border-b-0">
                <button className="flex w-full items-center gap-1 px-3 py-1.5 text-left hover:bg-muted" onClick={() => setOpen(open === v.name ? null : v.name)} title={v.about}>
                  <ChevronRight className={cn("size-3.5 transition-transform", open === v.name && "rotate-90")} />
                  <span className="font-mono">{v.name}</span>
                </button>
                {open === v.name && (
                  <ul className="pb-2">
                    <li className="px-3 pb-1 text-xs text-muted-foreground">{v.about}</li>
                    {v.columns.map((c) => (
                      <li key={c.name}>
                        <button className="flex w-full justify-between gap-2 px-6 py-0.5 text-left font-mono text-xs hover:bg-muted" onClick={() => insert(c.name)}>
                          <span>{c.name}</span>
                          <span className="text-muted-foreground">{c.type.toLowerCase()}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            ))}
          </aside>

          <section className="flex min-w-0 flex-col gap-3">
            <textarea
              ref={editor}
              value={sql}
              onChange={(e) => setSql(e.target.value)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                  e.preventDefault();
                  if (!running) void run("json");
                }
              }}
              spellCheck={false}
              rows={12}
              className="w-full resize-y rounded-md border bg-background p-3 font-mono text-sm leading-relaxed"
              aria-label={t("analysis.query")}
            />
            <div className="flex flex-wrap items-center gap-2">
              <Button onClick={() => void run("json")} disabled={!!running}>
                {running === "json" ? <Loader2 className="size-4 animate-spin" /> : <Play className="size-4" />} {t("analysis.run")}
              </Button>
              <Button variant="outline" onClick={() => void run("csv")} disabled={!!running}>
                {running === "csv" ? <Loader2 className="size-4 animate-spin" /> : <Download className="size-4" />} CSV
              </Button>
              <Button variant="outline" onClick={() => void run("parquet")} disabled={!!running}>
                {running === "parquet" ? <Loader2 className="size-4 animate-spin" /> : <Download className="size-4" />} Parquet
              </Button>
              <select className="h-9 rounded-md border bg-background px-2 text-sm" value="" onChange={(e) => e.target.value && setSql(EXAMPLES.find((x) => x.key === e.target.value)!.sql)} aria-label={t("analysis.examples")}>
                <option value="">{t("analysis.examples")}</option>
                {EXAMPLES.map((x) => (
                  <option key={x.key} value={x.key}>
                    {t(`analysis.example.${x.key as "dailyAverages"}`)}
                  </option>
                ))}
              </select>
              <span className="text-xs text-muted-foreground">{t("analysis.shortcut")}</span>
            </div>

            {error && <pre className="whitespace-pre-wrap rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive">{error}</pre>}
            {result && !error && (
              <div className="flex min-w-0 flex-col gap-2">
                <p className="text-xs text-muted-foreground">
                  {t("analysis.stats", { rows: fmtNumber(result.rows.length), scanned: bytes(result.bytesScanned), ms: fmtNumber(result.ms) })}
                  {result.truncated && ` · ${t("analysis.truncated")}`}
                  {result.rows.length > SHOWN && ` · ${t("analysis.shown", { n: fmtNumber(SHOWN) })}`}
                </p>
                <div className="max-h-[60vh] overflow-auto rounded-md border">
                  <table className="w-full text-sm">
                    <thead className="sticky top-0 bg-muted">
                      <tr>
                        {result.columns.map((c) => (
                          <th key={c} className="px-3 py-1.5 text-left font-mono text-xs font-medium whitespace-nowrap">
                            {c}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {result.rows.slice(0, SHOWN).map((row, i) => (
                        <tr key={i} className="border-t">
                          {result.columns.map((c) => (
                            <td key={c} className="px-3 py-1 font-mono text-xs whitespace-nowrap tabular-nums">
                              {row[c] === null || row[c] === undefined ? <span className="text-muted-foreground">null</span> : String(row[c])}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
