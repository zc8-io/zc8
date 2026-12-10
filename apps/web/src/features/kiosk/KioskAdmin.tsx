import { useMemo, useState, type ReactNode } from "react";
import { kioskPageLabel } from "@/features/safety/SafetyPanel";
import { useMutation, useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { adminCall, kioskOverviewQuery, type KioskOverview as Data } from "@/lib/admin-api";
import { API_URL, apiFetch } from "@/lib/api";
import { useNow } from "@/features/can2/use-now";
import { DESIGN_PX, DESIGN_SIZES, type DashboardSpec, type DesignSize, type Widget } from "@/lib/kiosk";
import { fmtDate, fmtDateTime, t } from "@/i18n";
import { PlayersAdmin } from "./PlayersAdmin";

// The displays app (DECISIONS.md D9-D11, D49): players (paired PCs/Pis) and their videowalls --
// PlayersAdmin.tsx --, dashboards (spec v1) and playlists. apps/api src/routes/admin-kiosk.ts.

const input = "rounded border bg-background px-2 py-1.5 text-sm";
type Act = (fn: () => Promise<unknown>) => void;

function Section({ title, children, aside }: { title: string; children: ReactNode; aside?: ReactNode }) {
  return (
    <section className="mb-6 rounded-xl border bg-card p-4 shadow-xs">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold">{title}</h2>
        {aside}
      </div>
      {children}
    </section>
  );
}


const TABS = ["players", "dashboards", "playlists"] as const;
type Tab = (typeof TABS)[number];

export function KioskAdmin({ org, pair }: { org: string; pair?: string }) {
  const { data } = useSuspenseQuery(kioskOverviewQuery(org));
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>("players");
  const run = useMutation({
    mutationFn: (fn: () => Promise<unknown>) => fn(),
    onMutate: () => setError(null),
    onError: (e) => setError(e instanceof Error ? e.message : String(e)),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["kiosk-admin", org] }),
  });
  const act: Act = (fn) => run.mutate(fn);
  const busy = run.isPending;

  return (
    <main className="mx-auto max-w-7xl p-4 md:p-6">
      <h1 className="text-xl font-bold">{t("apps.kiosk")}</h1>
      <p className="mb-4 max-w-3xl text-sm text-muted-foreground">{t("kiosk.help")}</p>
      <nav className="mb-5 flex gap-1 border-b" role="tablist">
        {TABS.map((k) => (
          <button
            key={k}
            type="button"
            role="tab"
            aria-selected={tab === k}
            onClick={() => setTab(k)}
            className={`-mb-px border-b-2 px-3 py-2 text-sm font-medium ${tab === k ? "border-primary text-foreground" : "border-transparent text-muted-foreground hover:text-foreground"}`}
          >
            {t(`kiosk.tabs.${k}`)}
          </button>
        ))}
      </nav>
      {error && <div className="mb-4 rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</div>}
      {tab === "players" && <PlayersAdmin org={org} data={data} act={act} busy={busy} pairCode={pair} />}
      {tab === "dashboards" && <Dashboards org={org} data={data} act={act} busy={busy} />}
      {tab === "playlists" && <Playlists org={org} data={data} act={act} busy={busy} />}
    </main>
  );
}

type P = { org: string; data: Data; act: Act; busy: boolean };

// The host agent next to the screen (tools/kiozc-agent, DECISIONS.md D34): heartbeat over NATS,
// commands answered by the agent, last screenshot.
const AGENT_ONLINE_MS = 45_000;
const AGENT_ACTIONS = ["reload", "screen_on", "screen_off", "screenshot", "reboot", "update"] as const;

export function AgentRow({ org, d }: { org: string; d: Data["players"][number] }) {
  const qc = useQueryClient();
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [showShot, setShowShot] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const shot = useQuery({
    queryKey: ["display-screenshot", org, d.id, d.screenshotAt],
    enabled: showShot && d.hasScreenshot,
    queryFn: async () => {
      const r = await apiFetch(`${API_URL}/api/orgs/${org}/kiosk/${d.id}/screenshot`);
      if (!r.ok) throw new Error(`${r.status}`);
      return (await r.json()) as { image: string; at: string };
    },
  });
  const now = useNow(15_000);
  const online = d.agentSeenAt && now - new Date(d.agentSeenAt).getTime() < AGENT_ONLINE_MS;
  const info = d.agentInfo ?? {};
  const facts = [
    info.version ? `v${info.version}` : null,
    typeof info.cpu_temp_c === "number" ? `${Math.round(info.cpu_temp_c)} °C` : null,
    typeof info.uptime_s === "number" ? t("kiosk.agent.uptime", { h: Math.floor(info.uptime_s / 3600) }) : null,
    info.browser_running === false ? t("kiosk.agent.browserDown") : null,
    typeof info.screen === "string" ? t(`kiosk.agent.screen.${info.screen === "off" ? "off" : "on"}`) : null,
  ].filter(Boolean);
  if (!d.agentSeenAt) return <p className="w-full text-xs text-muted-foreground">{t("kiosk.agent.none")}</p>;
  const send = async (a: (typeof AGENT_ACTIONS)[number]) => {
    if (a === "reboot" && !confirm(t("kiosk.agent.rebootConfirm", { name: d.name }))) return;
    if (a === "update" && !confirm(t("kiosk.agent.updateConfirm", { name: d.name }))) return;
    setBusy(a);
    setMsg(null);
    try {
      const r = await apiFetch(`${API_URL}/api/orgs/${org}/kiosk/${d.id}/agent/${a}`, { method: "POST" });
      const body = (await r.json().catch(() => ({}))) as { ok?: boolean; error?: string; data?: { current?: boolean; version?: string; from?: string; to?: string } };
      if (!r.ok || !body.ok) throw new Error(body.error ?? `${r.status}`);
      // D97: the player installs the newest signed release itself and restarts into it
      setMsg(
        a === "update" && body.data?.current
          ? t("kiosk.agent.updateCurrent", { v: body.data.version ?? "" })
          : a === "update" && body.data?.to
            ? t("kiosk.agent.updated", { from: body.data.from ?? "", to: body.data.to })
            : t("kiosk.agent.done"),
      );
      if (a === "screenshot") setShowShot(true);
      await qc.invalidateQueries({ queryKey: ["kiosk-admin", org] });
    } catch (err) {
      setMsg((err as Error).message);
    } finally {
      setBusy(null);
    }
  };
  return (
    <div className="w-full space-y-1 pl-4.5 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <span className={`rounded px-1.5 py-0.5 ${online ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300" : "bg-muted text-muted-foreground"}`}>
          {online ? t("kiosk.agent.online") : t("kiosk.agent.offline", { when: fmtDateTime(d.agentSeenAt) })}
        </span>
        {facts.map((f) => (
          <span key={f} className="text-muted-foreground">{f}</span>
        ))}
        <span className="ml-auto flex flex-wrap gap-1">
          {AGENT_ACTIONS.map((a) => (
            <Button key={a} size="xs" variant="outline" disabled={!online || !!busy} onClick={() => send(a)}>
              {busy === a ? "…" : t(`kiosk.agent.action.${a}`)}
            </Button>
          ))}
          <Button size="xs" variant="ghost" onClick={() => setShowHistory(!showHistory)}>
            {showHistory ? t("common.close") : t("kiosk.agent.history")}
          </Button>
          {d.hasScreenshot && (
            <Button size="xs" variant="ghost" onClick={() => setShowShot(!showShot)}>
              {showShot ? t("common.close") : t("kiosk.agent.lastShot")}
            </Button>
          )}
        </span>
      </div>
      {msg && <p className="text-muted-foreground" role="status">{msg}</p>}
      {showHistory && <AgentHistory org={org} id={d.id} />}
      {showShot && shot.data && (
        <figure className="max-w-md">
          <img src={shot.data.image} alt={t("kiosk.agent.shotAlt", { name: d.name })} className="rounded border" />
          <figcaption className="text-muted-foreground">{fmtDateTime(shot.data.at)}</figcaption>
        </figure>
      )}
    </div>
  );
}

type AgentEvent = { kind: "online" | "offline" | "version"; at: string; detail: { version?: string | null; from?: string; to?: string; lastSeen?: string | null } | null };

// The agent's presence history (fleet.agent_events, DECISIONS.md D50): online, offline (no
// heartbeat for a minute), version changes.
function AgentHistory({ org, id }: { org: string; id: string }) {
  const q = useQuery({
    queryKey: ["display-events", org, id],
    refetchInterval: 30_000,
    queryFn: async () => {
      const r = await apiFetch(`${API_URL}/api/orgs/${org}/kiosk/${id}/events?limit=30`);
      if (!r.ok) throw new Error(`${r.status}`);
      return (await r.json()) as AgentEvent[];
    },
  });
  if (!q.data) return <p className="text-muted-foreground">{q.error ? (q.error as Error).message : t("common.loading")}</p>;
  if (!q.data.length) return <p className="text-muted-foreground">{t("kiosk.agent.noHistory")}</p>;
  return (
    <ul className="max-w-md divide-y rounded border">
      {q.data.map((e) => (
        <li key={`${e.at}-${e.kind}`} className="flex items-center gap-2 px-2 py-1">
          <span className={`size-2 shrink-0 rounded-full ${e.kind === "online" ? "bg-emerald-500" : e.kind === "offline" ? "bg-destructive" : "bg-sky-500"}`} />
          <span className="font-medium">{t(`kiosk.agent.event.${e.kind}`)}</span>
          <span className="text-muted-foreground">
            {e.kind === "version" ? `${e.detail?.from ?? "?"} → ${e.detail?.to ?? "?"}` : e.kind === "online" && e.detail?.version ? `v${e.detail.version}` : ""}
          </span>
          <span className="ml-auto text-muted-foreground tabular-nums">{fmtDateTime(e.at)}</span>
        </li>
      ))}
    </ul>
  );
}

function Playlists({ org, data, act, busy }: P) {
  const [name, setName] = useState("");
  type Item = { dashboardId: string | null; page: string | null; durationSec: number };
  // an item is a dashboard or an app page (D76: the Safety app's lobby panels)
  const title = (it: Item) => (it.page ? kioskPageLabel(it.page) : (data.dashboards.find((d) => d.id === it.dashboardId)?.title ?? it.dashboardId));
  const save = (playlistId: string, items: Item[]) =>
    act(() =>
      adminCall("PUT", `/api/orgs/${org}/playlists/${playlistId}/items`, {
        items: items.map((i) => (i.page ? { page: i.page, duration_sec: i.durationSec } : { dashboard_id: i.dashboardId, duration_sec: i.durationSec })),
      }),
    );

  return (
    <Section
      title="Playlists"
      aside={
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            act(() => adminCall("POST", `/api/orgs/${org}/playlists`, { name }));
            setName("");
          }}
        >
          <input required placeholder={t("kiosk.newPlaylist")} value={name} onChange={(e) => setName(e.target.value)} className={input} />
          <Button type="submit" size="sm" variant="outline" disabled={busy}>{t("common.create")}</Button>
        </form>
      }
    >
      {data.playlists.map((p) => (
        <div key={p.id} className="mb-4 rounded border p-3">
          <div className="mb-2 flex items-center justify-between">
            <span className="font-medium">{p.name}</span>
            <Button size="xs" variant="ghost" disabled={busy} onClick={() => confirm(t("kiosk.deletePlaylistConfirm", { name: p.name })) && act(() => adminCall("DELETE", `/api/orgs/${org}/playlists/${p.id}`))}>
              {t("common.delete")}
            </Button>
          </div>
          <ol className="mb-2 space-y-1 text-sm">
            {p.items.map((it, i) => (
              <li key={`${it.dashboardId ?? it.page}-${i}`} className="flex items-center gap-2">
                <span className="w-5 text-muted-foreground">{i + 1}.</span>
                <span className="flex-1">{title(it)}</span>
                <input
                  type="number"
                  min={5}
                  max={3600}
                  defaultValue={it.durationSec}
                  aria-label={t("kiosk.seconds")}
                  className={`${input} w-20`}
                  onBlur={(e) => Number(e.target.value) !== it.durationSec && save(p.id, p.items.map((x, j) => (j === i ? { ...x, durationSec: Number(e.target.value) } : x)))}
                />
                <span className="text-xs text-muted-foreground">s</span>
                <Button size="xs" variant="ghost" disabled={busy || i === 0} aria-label={t("kiosk.moveUp")} onClick={() => save(p.id, p.items.map((_, j) => p.items[j === i ? i - 1 : j === i - 1 ? i : j]!))}>↑</Button>
                <Button size="xs" variant="ghost" disabled={busy} aria-label={t("common.remove")} onClick={() => save(p.id, p.items.filter((_, j) => j !== i))}>×</Button>
              </li>
            ))}
          </ol>
          <select
            value=""
            disabled={busy}
            aria-label={t("kiosk.addDashboardTo", { name: p.name })}
            onChange={(e) => {
              const v = e.target.value;
              if (v) save(p.id, [...p.items, v.startsWith("a:") ? { dashboardId: null, page: v.slice(2), durationSec: 30 } : { dashboardId: v.slice(2), page: null, durationSec: 30 }]);
            }}
            className={input}
          >
            <option value="">{t("kiosk.addDashboard")}</option>
            {data.pages.length > 0 && (
              <optgroup label={t("kiosk.appPages")}>
                {data.pages.map((pg) => (
                  <option key={pg} value={`a:${pg}`}>{kioskPageLabel(pg)}</option>
                ))}
              </optgroup>
            )}
            <optgroup label={t("kiosk.dashboards")}>
              {data.dashboards.map((d) => (
                <option key={d.id} value={`d:${d.id}`}>{d.title}</option>
              ))}
            </optgroup>
          </select>
        </div>
      ))}
    </Section>
  );
}

function widgetLabel(w: Widget, sensors: Data["sensors"], teams: Data["teams"] = []) {
  if (w.type === "energy") return `${t("kiosk.widget.energy")}: ${w.title} — ${w.teamId ? (teams.find((tm) => tm.id === w.teamId)?.name ?? "?") : t("kiosk.widget.wholeOrg")}`;
  if (w.type === "text") return `${t("kiosk.widget.text")}: ${w.title ?? w.body.slice(0, 40)}`;
  return t("kiosk.widget.seriesLabel", { title: w.title, n: w.sensorIds.length, minutes: w.minutes, types: w.sensorIds.map((id) => sensors.find((s) => s.id === id)?.type ?? "?").join(", ") });
}

type ShareRow = { id: string; label: string | null; createdAt: string; expiresAt: string | null; revokedAt: string | null };

// Public share links of one dashboard (DECISIONS.md D10): create (the link is shown once), list,
// revoke. A link makes the dashboard public.
function SharePanel({ org, dashboardId, act, busy }: { org: string; dashboardId: string; act: Act; busy: boolean }) {
  const [rows, setRows] = useState<ShareRow[] | null>(null);
  const [created, setCreated] = useState<string | null>(null);
  const base = `/api/orgs/${org}/dashboards/${dashboardId}/shares`;
  const reload = () => adminCall("GET", base).then((r) => setRows(r as ShareRow[]));
  return (
    <div className="mt-2 rounded bg-muted/40 p-2 text-xs">
      {created && (
        <div className="mb-2 rounded border border-amber-500/40 bg-amber-500/10 p-2">
          <p className="mb-1 font-medium">{t("kiosk.linkOnce")}</p>
          <code className="block break-all">{created}</code>
          <Button size="xs" variant="outline" className="mt-1" onClick={() => void navigator.clipboard.writeText(created)}>{t("common.copy")}</Button>
        </div>
      )}
      <div className="flex gap-2">
        <Button
          size="xs"
          disabled={busy}
          onClick={() =>
            act(async () => {
              const r = (await adminCall("POST", base, {})) as { path: string };
              setCreated(`${window.location.origin}${r.path}`);
              await reload();
            })
          }
        >
          {t("kiosk.newLink")}
        </Button>
        <Button size="xs" variant="outline" disabled={busy} onClick={() => void reload()}>
          {rows ? t("kiosk.refresh") : t("kiosk.viewLinks")}
        </Button>
      </div>
      {rows && (
        <ul className="mt-2 divide-y">
          {rows.length === 0 && <li className="py-1 text-muted-foreground">{t("kiosk.noLinks")}</li>}
          {rows.map((x) => (
            <li key={x.id} className="flex items-center justify-between py-1">
              <span>
                {t("kiosk.created", { date: fmtDateTime(x.createdAt) })}
                {x.revokedAt ? <span className="ml-2 text-muted-foreground">({t("kiosk.revoked")})</span> : x.expiresAt ? <span className="ml-2">{t("kiosk.expires", { date: fmtDate(x.expiresAt) })}</span> : null}
              </span>
              {!x.revokedAt && (
                <Button size="xs" variant="ghost" disabled={busy} onClick={() => act(async () => { await adminCall("DELETE", `${base}/${x.id}`); await reload(); })}>
                  {t("prov.revoke")}
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function Dashboards({ org, data, act, busy }: P) {
  const [title, setTitle] = useState("");
  const [widgets, setWidgets] = useState<Widget[]>([]);
  const [size, setSize] = useState<DesignSize | "">("xl");
  const [sharing, setSharing] = useState<string | null>(null);
  return (
    <Section title={`Dashboards (${data.dashboards.length})`}>
      <ul className="mb-4 divide-y text-sm">
        {data.dashboards.map((d) => (
          <li key={d.id} className="py-2">
            <div className="flex items-start justify-between gap-2">
              <span>
                <span className="font-medium">{d.title}</span>
                {d.visibility === "public" && <span className="ml-2 rounded bg-sky-500/15 px-1.5 py-0.5 text-xs text-sky-700 dark:text-sky-300">{t("visibility.public").toLowerCase()}</span>}
                <span className="block text-xs text-muted-foreground">{d.spec.widgets.map((w) => widgetLabel(w, data.sensors, data.teams)).join(" · ")}</span>
              </span>
              <span className="flex gap-1">
                <SizeSelect
                  value={d.spec.size ?? ""}
                  disabled={busy}
                  onChange={(v) => act(() => adminCall("PATCH", `/api/orgs/${org}/dashboards/${d.id}`, { spec: withSize(d.spec, v) }))}
                />
                <Button size="xs" variant="outline" onClick={() => setSharing(sharing === d.id ? null : d.id)}>{t("kiosk.share")}</Button>
                <Button size="xs" variant="destructive" disabled={busy} onClick={() => confirm(t("kiosk.deleteDashboardConfirm", { name: d.title })) && act(() => adminCall("DELETE", `/api/orgs/${org}/dashboards/${d.id}`))}>
                  {t("common.delete")}
                </Button>
              </span>
            </div>
            {sharing === d.id && <SharePanel org={org} dashboardId={d.id} act={act} busy={busy} />}
          </li>
        ))}
      </ul>
      <div className="rounded bg-muted/40 p-3">
        <h3 className="mb-2 text-sm font-semibold">{t("kiosk.newDashboard")}</h3>
        <input placeholder={t("kiosk.title")} value={title} onChange={(e) => setTitle(e.target.value)} className={`${input} mb-2 w-full`} />
        <ul className="mb-2 space-y-1 text-sm">
          {widgets.map((w, i) => (
            <li key={i} className="flex items-center justify-between">
              <span>{widgetLabel(w, data.sensors, data.teams)}</span>
              <Button size="xs" variant="ghost" onClick={() => setWidgets(widgets.filter((_, j) => j !== i))}>×</Button>
            </li>
          ))}
        </ul>
        {widgets.length < 6 && <WidgetBuilder sensors={data.sensors} teams={data.teams ?? []} onAdd={(w) => setWidgets([...widgets, w])} />}
        <div className="mt-3 flex flex-wrap items-center gap-2 text-sm">
          <span>{t("kiosk.size.label")}</span>
          <SizeSelect value={size} onChange={setSize} />
          <span className="text-xs text-muted-foreground">{t("kiosk.size.help")}</span>
        </div>
        {widgets.length > 0 && <LayoutPreview widgets={widgets} size={size || null} label={(w) => widgetLabel(w, data.sensors, data.teams)} />}
        <Button
          className="mt-3"
          size="sm"
          disabled={busy || !title || widgets.length === 0}
          onClick={() => {
            act(() => adminCall("POST", `/api/orgs/${org}/dashboards`, { title, spec: withSize({ widgets }, size) }));
            setTitle("");
            setWidgets([]);
          }}
        >
          {t("kiosk.saveDashboard")}
        </Button>
      </div>
    </Section>
  );
}

const withSize = (spec: DashboardSpec, size: DesignSize | ""): DashboardSpec => (size ? { ...spec, size } : { widgets: spec.widgets });

function SizeSelect({ value, onChange, disabled }: { value: DesignSize | ""; onChange: (v: DesignSize | "") => void; disabled?: boolean }) {
  return (
    <select value={value} disabled={disabled} onChange={(e) => onChange(e.target.value as DesignSize | "")} className="rounded border bg-background px-1.5 py-0.5 text-xs" aria-label={t("kiosk.size.label")} title={t("kiosk.size.help")}>
      <option value="">{t("kiosk.size.fill")}</option>
      {DESIGN_SIZES.map((s) => (
        <option key={s} value={s}>
          {s} · {DESIGN_PX[s][0]}×{DESIGN_PX[s][1]}
        </option>
      ))}
    </select>
  );
}

// The dashboard's layout at its design size, drawn to scale (what the TV shows, scaled to its screen).
function LayoutPreview({ widgets, size, label }: { widgets: Widget[]; size: DesignSize | null; label: (w: Widget) => string }) {
  const [w, h] = size ? DESIGN_PX[size] : [1920, 1080];
  const cols = widgets.length === 1 ? 1 : widgets.length <= 4 ? 2 : 3;
  return (
    <figure className="mt-3">
      <div className="relative w-full max-w-xl overflow-hidden rounded-md border bg-neutral-900" style={{ aspectRatio: `${w} / ${h}` }}>
        <div className="grid h-full w-full gap-1.5 p-1.5" style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}>
          {widgets.map((wg, i) => (
            <div key={i} className="flex min-h-0 items-center justify-center overflow-hidden rounded bg-white/10 p-1 text-center text-[10px] text-white/80">
              {label(wg)}
            </div>
          ))}
        </div>
      </div>
      <figcaption className="mt-1 text-xs text-muted-foreground">{size ? t("kiosk.size.preview", { w, h }) : t("kiosk.size.previewFill")}</figcaption>
    </figure>
  );
}

function WidgetBuilder({ sensors, teams, onAdd }: { sensors: Data["sensors"]; teams: Data["teams"]; onAdd: (w: Widget) => void }) {
  const [type, setType] = useState<Widget["type"]>("series");
  const [teamId, setTeamId] = useState("");
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [minutes, setMinutes] = useState(60);
  const [filter, setFilter] = useState("");
  const [picked, setPicked] = useState<string[]>([]);
  const shown = useMemo(() => {
    const f = filter.trim().toLowerCase();
    return (f ? sensors.filter((s) => s.label.toLowerCase().includes(f)) : sensors).slice(0, 200);
  }, [filter, sensors]);

  return (
    <div className="flex flex-col gap-2 rounded border bg-background p-2 text-sm">
      <select value={type} onChange={(e) => setType(e.target.value as Widget["type"])} className={input} aria-label={t("kiosk.widget.type")}>
        <option value="series">{t("kiosk.widget.series")}</option>
        <option value="text">{t("kiosk.widget.text")}</option>
        <option value="energy">{t("kiosk.widget.energy")}</option>
      </select>
      {type === "energy" && (
        <>
          <input placeholder={t("kiosk.chartTitle")} value={title} onChange={(e) => setTitle(e.target.value)} className={input} />
          <select value={teamId} onChange={(e) => setTeamId(e.target.value)} className={input} aria-label={t("kiosk.widget.energyScope")}>
            <option value="">{t("kiosk.widget.wholeOrg")}</option>
            {teams.map((tm) => (
              <option key={tm.id} value={tm.id}>{t("kiosk.widget.teamMeters", { team: tm.name })}</option>
            ))}
          </select>
        </>
      )}
      {type === "text" && (
        <>
          <input placeholder={t("kiosk.titleOptional")} value={title} onChange={(e) => setTitle(e.target.value)} className={input} />
          <textarea placeholder={t("kiosk.message")} value={body} onChange={(e) => setBody(e.target.value)} className={input} rows={3} maxLength={2000} />
        </>
      )}
      {type === "series" && (
        <>
          <div className="flex gap-2">
            <input placeholder={t("kiosk.chartTitle")} value={title} onChange={(e) => setTitle(e.target.value)} className={`${input} flex-1`} />
            <select value={minutes} onChange={(e) => setMinutes(Number(e.target.value))} className={input} aria-label={t("kiosk.window")}>
              {[60, 360, 1440, 10080].map((m) => (
                <option key={m} value={m}>{m < 1440 ? `${m / 60} h` : `${m / 1440} d`}</option>
              ))}
            </select>
          </div>
          <input placeholder={t("kiosk.filterSensors")} value={filter} onChange={(e) => setFilter(e.target.value)} className={input} />
          <div className="max-h-40 overflow-y-auto rounded border p-1">
            {shown.map((s) => (
              <label key={s.id} className="flex items-center gap-2 px-1 py-0.5">
                <input
                  type="checkbox"
                  checked={picked.includes(s.id)}
                  disabled={!picked.includes(s.id) && picked.length >= 12}
                  onChange={() => setPicked(picked.includes(s.id) ? picked.filter((x) => x !== s.id) : [...picked, s.id])}
                />
                {s.label}
              </label>
            ))}
          </div>
          <span className="text-xs text-muted-foreground">{t("kiosk.pickedSensors", { n: picked.length })}</span>
        </>
      )}
      <Button
        size="sm"
        variant="outline"
        disabled={(type === "series" && (!title || picked.length === 0)) || (type === "text" && !body) || (type === "energy" && !title)}
        onClick={() => {
          onAdd(
            type === "energy"
              ? { type, title, teamId: teamId || null }
              : type === "text"
                ? { type, body, ...(title ? { title } : {}) }
                : { type, title, sensorIds: picked, minutes },
          );
          setTitle("");
          setBody("");
          setPicked([]);
        }}
      >
        {t("kiosk.addWidget")}
      </Button>
    </div>
  );
}
