import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CircleStop, Gauge, LoaderCircle, Play, Plus, Settings2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { type Bench, type Overview, type Run, fmtDuration, liveQuery, overviewQuery, runsQuery, tbCall, useNow } from "@/lib/testbench";
import { fmtDateTime, fmtNumber, t } from "@/i18n";
import { RunCharts } from "./RunCharts";
import { TeamViewBar } from "@/components/TeamViewBar";
import { meContextQuery } from "@/lib/me-context";

// Engine test benches (DECISIONS.md D38), one org app since D43: the org's benches on top (each
// marked with the team that runs it; ?team= narrows to a team's grant), the selected one below --
// live channels and the run in progress, the run history, and each run's data. Rights are per bench
// (canManage / canRun), worked out by the API.
const input = "h-8 rounded-md border bg-background px-2 text-sm";
const STATUS: Record<Run["status"], string> = {
  running: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
  completed: "bg-muted text-muted-foreground",
  aborted: "bg-destructive/15 text-destructive",
};

export function TestBenchApp({ org, team, benchId, runId, onSelect }: { org: string; team: string | undefined; benchId?: string; runId?: string; onSelect: (s: { bench?: string; run?: string }) => void }) {
  const qc = useQueryClient();
  const ov = useQuery(overviewQuery(org, team));
  const [adding, setAdding] = useState<"bench" | "engine" | null>(null);
  const now = useNow();
  const bench = ov.data?.benches.find((b) => b.id === benchId) ?? ov.data?.benches[0];
  const refresh = () => qc.invalidateQueries({ queryKey: ["testbench", org] });
  const { data: me } = useQuery(meContextQuery);
  const teamName = (slug: string) => me?.orgs.find((o) => o.slug === org)?.teams.find((tm) => tm.slug === slug)?.name ?? slug;
  const engineName = (id: string | null) => {
    const e = ov.data?.engines.find((x) => x.id === id);
    return e ? `${e.manufacturer} ${e.model}${e.serial ? ` #${e.serial}` : ""}` : null;
  };

  return (
    <main className="flex min-h-screen w-full min-w-0 flex-col">
      <header className="flex flex-wrap items-center gap-3 border-b px-4 py-3 sm:px-6">
        <Gauge className="size-5 text-muted-foreground" aria-hidden />
        <h1 className="text-lg font-semibold">{t("apps.testbench")}</h1>
        {ov.data && <span className="text-xs text-muted-foreground">{t("testbench.summary", { benches: ov.data.benches.length, running: ov.data.benches.filter((b) => b.run).length })}</span>}
        {ov.data?.canCreate && (
          <div className="ml-auto flex gap-2">
            <Button size="sm" variant="outline" onClick={() => setAdding(adding === "engine" ? null : "engine")}>
              <Plus className="size-4" /> {t("testbench.addEngine")}
            </Button>
            <Button size="sm" onClick={() => setAdding(adding === "bench" ? null : "bench")}>
              <Plus className="size-4" /> {t("testbench.addBench")}
            </Button>
          </div>
        )}
      </header>
      <div className="grid gap-4 p-4 sm:p-6">
        <TeamViewBar org={org} app="testbench" team={team} />
        {adding && ov.data && (
          <AddForm
            org={org}
            team={team}
            ov={ov.data}
            kind={adding}
            onDone={async (id) => {
              setAdding(null);
              await refresh();
              if (id) onSelect({ bench: id });
            }}
          />
        )}
        {ov.isPending ? (
          <p className="text-sm text-muted-foreground">{t("common.loading")}</p>
        ) : ov.isError ? (
          <p className="text-sm text-destructive">{ov.error.message}</p>
        ) : !ov.data.benches.length ? (
          <div className="grid justify-items-center gap-2 rounded-xl border border-dashed p-10 text-center text-sm text-muted-foreground">
            <Gauge className="size-8" />
            {ov.data.canCreate ? t("testbench.emptyLead") : t("testbench.empty")}
          </div>
        ) : (
          <>
            <nav className="grid grid-cols-[repeat(auto-fill,minmax(16rem,1fr))] gap-2.5" aria-label={t("testbench.benches")}>
              {ov.data.benches.map((b) => (
                <button
                  key={b.id}
                  type="button"
                  aria-current={b.id === bench?.id}
                  onClick={() => onSelect({ bench: b.id })}
                  className="grid gap-1 rounded-xl border bg-card px-3 py-2.5 text-left transition hover:border-primary/50 aria-[current=true]:border-primary aria-[current=true]:ring-3 aria-[current=true]:ring-primary/15"
                >
                  <span className="flex items-center gap-2">
                    {b.code && <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px]">{b.code}</span>}
                    <span className="min-w-0 truncate font-medium">{b.name}</span>
                    {b.team && <span className="shrink-0 text-[11px] text-muted-foreground">{teamName(b.team)}</span>}
                    <span className={`ml-auto rounded px-1.5 py-0.5 text-[11px] ${b.run ? STATUS.running : "bg-muted text-muted-foreground"}`}>{b.run ? t("testbench.running") : t("testbench.idle")}</span>
                  </span>
                  <span className="truncate text-xs text-muted-foreground">
                    {b.run ? `${b.run.name} · ${fmtDuration(now - new Date(b.run.startedAt).getTime())}` : t("testbench.devices", { n: b.devices.length })}
                  </span>
                  {b.run?.engineId && <span className="truncate text-xs">{engineName(b.run.engineId)}</span>}
                </button>
              ))}
            </nav>
            {bench && <BenchView key={bench.id} org={org} team={team} ov={ov.data} bench={bench} runId={runId} onRun={(id) => onSelect({ bench: bench.id, run: id })} refresh={refresh} engineName={engineName} />}
          </>
        )}
      </div>
    </main>
  );
}

function BenchView({ org, team, ov, bench, runId, onRun, refresh, engineName }: { org: string; team: string | undefined; ov: Overview; bench: Bench; runId?: string; onRun: (id?: string) => void; refresh: () => void; engineName: (id: string | null) => string | null }) {
  const runs = useQuery(runsQuery(org, team, bench.id));
  const [setup, setSetup] = useState(false);
  const now = useNow();
  const run = runs.data?.find((r) => r.id === runId) ?? bench.run ?? runs.data?.[0] ?? null;
  return (
    <div className="grid items-start gap-4 xl:grid-cols-[22rem_minmax(0,1fr)]">
      <aside className="grid gap-4">
        <section className="rounded-xl border bg-card p-4">
          <div className="flex items-start gap-2">
            <div className="min-w-0">
              <h2 className="font-semibold">{bench.name}</h2>
              {bench.description && <p className="text-xs text-muted-foreground">{bench.description}</p>}
            </div>
            {bench.canManage && (
              <Button size="icon-sm" variant="ghost" className="ml-auto" onClick={() => setSetup((s) => !s)} aria-label={t("testbench.setup")}>
                <Settings2 />
              </Button>
            )}
          </div>
          {setup && <DevicesSetup org={org} team={team} ov={ov} bench={bench} onDone={() => (setSetup(false), refresh())} />}
          <ul className="mt-2 grid gap-1 text-xs">
            {bench.devices.map((d) => (
              <li key={d.deviceId} className="flex items-center gap-2">
                <span className="rounded bg-muted px-1.5 py-px font-mono text-[10px] uppercase">{d.role === "can" ? "CAN" : t("testbench.roleBench")}</span>
                <span className="truncate">{d.label ?? d.device}</span>
              </li>
            ))}
            {!bench.devices.length && <li className="text-muted-foreground">{t("testbench.noDevices")}</li>}
          </ul>
        </section>
        {bench.canRun ? <RunControl org={org} team={team} ov={ov} bench={bench} refresh={refresh} onStarted={onRun} /> : <p className="rounded-xl border border-dashed p-3 text-xs text-muted-foreground">{t("testbench.viewOnly")}</p>}
        <LivePanel org={org} team={team} bench={bench} />
        <section className="rounded-xl border bg-card p-4">
          <h3 className="mb-2 text-sm font-semibold">{t("testbench.history")}</h3>
          {runs.isPending ? (
            <p className="text-xs text-muted-foreground">{t("common.loading")}</p>
          ) : !runs.data?.length ? (
            <p className="text-xs text-muted-foreground">{t("testbench.noRuns")}</p>
          ) : (
            <ul className="grid max-h-80 gap-1 overflow-auto">
              {runs.data.map((r) => (
                <li key={r.id}>
                  <button type="button" onClick={() => onRun(r.id)} aria-current={r.id === run?.id} className="grid w-full gap-0.5 rounded-lg px-2 py-1.5 text-left text-xs hover:bg-muted aria-[current=true]:bg-accent">
                    <span className="flex items-center gap-2">
                      <span className="min-w-0 truncate font-medium">{r.name}</span>
                      <span className={`ml-auto shrink-0 rounded px-1.5 py-px text-[10px] ${STATUS[r.status]}`}>{t(`testbench.status.${r.status}`)}</span>
                    </span>
                    <span className="text-muted-foreground">
                      {fmtDateTime(r.startedAt)} · {fmtDuration((r.endedAt ? new Date(r.endedAt).getTime() : now) - new Date(r.startedAt).getTime())}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      </aside>
      <section className="grid min-w-0 gap-3">
        {run ? (
          <>
            <RunHeader org={org} team={team} run={run} engine={engineName(run.engineId)} refresh={() => (refresh(), runs.refetch())} />
            <RunCharts key={run.id} org={org} team={team} run={run} />
          </>
        ) : (
          <p className="rounded-xl border border-dashed p-10 text-center text-sm text-muted-foreground">{t("testbench.pickRun")}</p>
        )}
      </section>
    </div>
  );
}

function RunControl({ org, team, ov, bench, refresh, onStarted }: { org: string; team: string | undefined; ov: Overview; bench: Bench; refresh: () => void; onStarted: (id: string) => void }) {
  const [f, setF] = useState({ name: "", procedure: "", engineId: "" });
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const now = useNow();
  const go = async (k: string, fn: () => Promise<unknown>) => {
    setBusy(k);
    setError(null);
    try {
      await fn();
      refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  const r = bench.run;
  return (
    <section className="rounded-xl border bg-card p-4">
      {r ? (
        <div className="grid gap-2">
          <div className="flex items-center gap-2">
            <span className="relative flex size-2.5">
              <span className="absolute inline-flex size-full animate-ping rounded-full bg-emerald-500 opacity-60 motion-reduce:animate-none" />
              <span className="relative inline-flex size-2.5 rounded-full bg-emerald-500" />
            </span>
            <span className="text-sm font-semibold">{t("testbench.inProgress")}</span>
            <span className="ml-auto font-mono text-sm tabular-nums">{fmtDuration(now - new Date(r.startedAt).getTime())}</span>
          </div>
          <p className="text-xs text-muted-foreground">
            {r.name}
            {r.source === "pc" ? ` · ${t("testbench.startedByPc")}` : ""}
          </p>
          <div className="flex gap-2">
            <Button size="sm" variant="outline" disabled={!!busy} onClick={() => go("done", () => tbCall(org, team, "POST", `/runs/${r.id}/stop`, { status: "completed" }))}>
              {busy === "done" ? <LoaderCircle className="size-4 animate-spin" /> : <CircleStop className="size-4" />} {t("testbench.finish")}
            </Button>
            <Button size="sm" variant="destructive" disabled={!!busy} onClick={() => go("abort", () => tbCall(org, team, "POST", `/runs/${r.id}/stop`, { status: "aborted" }))}>
              {t("testbench.abort")}
            </Button>
          </div>
        </div>
      ) : (
        <form
          className="grid gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void go("start", async () => {
              const row = await tbCall<Run>(org, team, "POST", "/runs", { benchId: bench.id, name: f.name, procedure: f.procedure || undefined, engineId: f.engineId || null });
              setF({ name: "", procedure: "", engineId: "" });
              onStarted(row.id);
            });
          }}
        >
          <h3 className="text-sm font-semibold">{t("testbench.startRun")}</h3>
          <p className="text-xs text-muted-foreground">{t("testbench.startHint")}</p>
          <input id="tb-name" required className={input} placeholder={t("testbench.runName")} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
          <input id="tb-procedure" className={input} placeholder={t("testbench.procedure")} value={f.procedure} onChange={(e) => setF({ ...f, procedure: e.target.value })} />
          <select id="tb-engine" className={input} value={f.engineId} onChange={(e) => setF({ ...f, engineId: e.target.value })} aria-label={t("testbench.engine")}>
            <option value="">{t("testbench.noEngine")}</option>
            {ov.engines.map((e) => (
              <option key={e.id} value={e.id}>
                {e.manufacturer} {e.model}
                {e.serial ? ` #${e.serial}` : ""}
              </option>
            ))}
          </select>
          <Button type="submit" size="sm" disabled={!!busy || !f.name.trim()}>
            {busy === "start" ? <LoaderCircle className="size-4 animate-spin" /> : <Play className="size-4" />} {t("testbench.start")}
          </Button>
        </form>
      )}
      {error && <p className="mt-2 text-xs text-destructive">{error}</p>}
    </section>
  );
}

function LivePanel({ org, team, bench }: { org: string; team: string | undefined; bench: Bench }) {
  const live = useQuery({ ...liveQuery(org, team, bench.id), enabled: bench.devices.some((d) => d.role === "bench") });
  const values = live.data?.devices.flatMap((d) => d.values) ?? [];
  const now = useNow();
  const newest = values.reduce((m, v) => Math.max(m, v.t), 0);
  const stale = newest && now - newest > 60_000;
  return (
    <section className="rounded-xl border bg-card p-4">
      <div className="mb-2 flex items-center gap-2">
        <h3 className="text-sm font-semibold">{t("testbench.live")}</h3>
        {newest > 0 && <span className={`ml-auto text-[11px] ${stale ? "text-amber-600 dark:text-amber-400" : "text-muted-foreground"}`}>{t("testbench.lastReading", { s: fmtNumber(Math.max(0, (now - newest) / 1000), { maximumFractionDigits: 0 }) })}</span>}
      </div>
      {!values.length ? (
        <p className="text-xs text-muted-foreground">{t("testbench.noLive")}</p>
      ) : (
        <dl className="grid grid-cols-2 gap-x-3 gap-y-1.5 text-xs">
          {values.map((v) => (
            <div key={v.type} className="min-w-0">
              <dt className="truncate font-mono text-[10px] text-muted-foreground">{v.type}</dt>
              <dd className="font-mono text-base font-semibold tabular-nums">{fmtNumber(v.v, { maximumFractionDigits: Math.abs(v.v) >= 100 ? 0 : 1 })}</dd>
            </div>
          ))}
        </dl>
      )}
    </section>
  );
}

function RunHeader({ org, team, run, engine, refresh }: { org: string; team: string | undefined; run: Run; engine: string | null; refresh: () => void }) {
  const [notes, setNotes] = useState(run.notes ?? "");
  const [saved, setSaved] = useState(false);
  const kv = (o: Record<string, unknown>) => Object.entries(o);
  return (
    <section className="grid gap-2 rounded-xl border bg-card p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="font-semibold">{run.name}</h2>
        <span className={`rounded px-1.5 py-0.5 text-[11px] ${STATUS[run.status]}`}>{t(`testbench.status.${run.status}`)}</span>
        {run.procedure && <span className="rounded bg-muted px-1.5 py-0.5 text-[11px]">{run.procedure}</span>}
        <span className="ml-auto text-xs text-muted-foreground">
          {fmtDateTime(run.startedAt)} → {run.endedAt ? fmtDateTime(run.endedAt) : t("testbench.now")}
        </span>
      </div>
      <div className="flex flex-wrap gap-x-6 gap-y-1 text-xs">
        <span>
          <span className="text-muted-foreground">{t("testbench.engine")}:</span> {engine ?? "—"}
        </span>
        {kv(run.benchParams).length > 0 && (
          <span>
            <span className="text-muted-foreground">{t("testbench.params")}:</span> {kv(run.benchParams).map(([k, v]) => `${k} ${String(v)}`).join(" · ")}
          </span>
        )}
        {kv(run.ambient).length > 0 && (
          <span>
            <span className="text-muted-foreground">{t("testbench.ambient")}:</span> {kv(run.ambient).map(([k, v]) => `${k} ${String(v)}`).join(" · ")}
          </span>
        )}
      </div>
      <div className="flex items-start gap-2">
        <textarea id="tb-notes" className="h-14 min-w-0 flex-1 rounded-md border bg-background px-2 py-1.5 text-xs" placeholder={t("testbench.notes")} value={notes} onChange={(e) => (setNotes(e.target.value), setSaved(false))} />
        <Button
          size="sm"
          variant="outline"
          disabled={notes === (run.notes ?? "")}
          onClick={async () => {
            await tbCall(org, team, "PATCH", `/runs/${run.id}`, { notes: notes || null });
            setSaved(true);
            refresh();
          }}
        >
          {saved ? t("testbench.saved") : t("testbench.save")}
        </Button>
      </div>
    </section>
  );
}

function DevicesSetup({ org, team, ov, bench, onDone }: { org: string; team: string | undefined; ov: Overview; bench: Bench; onDone: () => void }) {
  const [rows, setRows] = useState(bench.devices.map((d) => ({ deviceId: d.deviceId, role: d.role, label: d.label ?? "" })));
  const [error, setError] = useState<string | null>(null);
  const known = new Map([...ov.devices.map((d) => [d.id, d.label] as const), ...bench.devices.map((d) => [d.deviceId, d.device] as const)]);
  const free = ov.devices.filter((d) => !rows.some((r) => r.deviceId === d.id) && !ov.benches.some((b) => b.id !== bench.id && b.devices.some((x) => x.deviceId === d.id)));
  return (
    <div className="mt-3 grid gap-2 rounded-lg border bg-muted/20 p-3 text-xs">
      <p className="text-muted-foreground">{t("testbench.setupHint")}</p>
      {rows.map((r, i) => (
        <div key={r.deviceId} className="grid grid-cols-[1fr_auto] gap-1.5">
          <span className="truncate font-mono">{known.get(r.deviceId) ?? r.deviceId}</span>
          <button type="button" className="text-muted-foreground hover:text-destructive" onClick={() => setRows(rows.filter((_, j) => j !== i))}>
            ×
          </button>
          <select className={`${input} h-7 text-xs`} value={r.role} onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, role: e.target.value as "bench" | "can" } : x)))} aria-label={t("testbench.role")}>
            <option value="bench">{t("testbench.roleBenchLong")}</option>
            <option value="can">{t("testbench.roleCanLong")}</option>
          </select>
          <input className={`${input} h-7 text-xs`} placeholder={t("testbench.label")} value={r.label} onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)))} />
        </div>
      ))}
      <select className={`${input} h-7 text-xs`} value="" onChange={(e) => e.target.value && setRows([...rows, { deviceId: e.target.value, role: "bench", label: "" }])} aria-label={t("testbench.addDevice")}>
        <option value="">+ {t("testbench.addDevice")}</option>
        {free.map((d) => (
          <option key={d.id} value={d.id}>
            {d.label}
          </option>
        ))}
      </select>
      {error && <p className="text-destructive">{error}</p>}
      <Button
        size="sm"
        onClick={async () => {
          try {
            await tbCall(org, team, "PUT", `/benches/${bench.id}/devices`, { devices: rows.map((r) => ({ deviceId: r.deviceId, role: r.role, label: r.label || undefined })) });
            onDone();
          } catch (e) {
            setError((e as Error).message);
          }
        }}
      >
        {t("testbench.save")}
      </Button>
    </div>
  );
}

// Who runs the new bench/engine: the open team view's team by default, else the caller's first choice.
function AddForm({ org, team, ov, kind, onDone }: { org: string; team: string | undefined; ov: Overview; kind: "bench" | "engine"; onDone: (id?: string) => void }) {
  const [f, setF] = useState({ a: "", b: "", c: "", d: "" });
  const [owner, setOwner] = useState<string>(() => (ov.team && ov.owners.teams.some((tm) => tm.id === ov.team!.id) ? ov.team.id : ov.owners.org ? "" : (ov.owners.teams[0]?.id ?? "")));
  const [error, setError] = useState<string | null>(null);
  return (
    <form
      className="grid gap-2 rounded-xl border bg-card p-4 sm:grid-cols-5"
      onSubmit={async (e) => {
        e.preventDefault();
        setError(null);
        try {
          if (kind === "bench") {
            const row = await tbCall<{ id: string }>(org, team, "POST", "/benches", { name: f.a, code: f.b || undefined, description: f.c || undefined, teamId: owner || null });
            onDone(row.id);
          } else {
            await tbCall(org, team, "POST", "/engines", { manufacturer: f.a, model: f.b, serial: f.c || undefined, description: f.d || undefined, teamId: owner || null });
            onDone();
          }
        } catch (err) {
          setError((err as Error).message);
        }
      }}
    >
      <h3 className="text-sm font-semibold sm:col-span-5">{kind === "bench" ? t("testbench.addBench") : t("testbench.addEngine")}</h3>
      <input required className={input} placeholder={kind === "bench" ? t("testbench.benchName") : t("testbench.manufacturer")} value={f.a} onChange={(e) => setF({ ...f, a: e.target.value })} />
      <input required={kind === "engine"} className={input} placeholder={kind === "bench" ? t("testbench.code") : t("testbench.model")} value={f.b} onChange={(e) => setF({ ...f, b: e.target.value })} />
      <input className={input} placeholder={kind === "bench" ? t("testbench.description") : t("testbench.serial")} value={f.c} onChange={(e) => setF({ ...f, c: e.target.value })} />
      <select className={input} value={owner} onChange={(e) => setOwner(e.target.value)} aria-label={t("testbench.owner")}>
        {ov.owners.org && <option value="">{t("testbench.ownerOrg")}</option>}
        {ov.owners.teams.map((tm) => (
          <option key={tm.id} value={tm.id}>
            {tm.slug}
          </option>
        ))}
      </select>
      <Button type="submit" size="sm">
        {t("testbench.create")}
      </Button>
      {error && <p className="text-xs text-destructive sm:col-span-5">{error}</p>}
    </form>
  );
}
