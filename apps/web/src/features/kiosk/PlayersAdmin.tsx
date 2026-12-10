import { useMemo, useState, type DragEvent, type ReactNode } from "react";
import { Copy, ExternalLink, ListVideo, LayoutDashboard, Monitor as MonitorIcon, Plus, Radio, RectangleHorizontal, RectangleVertical, Trash2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { adminCall, type KioskOverview as Data, type Screen } from "@/lib/admin-api";
import { kioskPageLabel } from "@/features/safety/SafetyPanel";
import { cn } from "@/lib/utils";
import { t } from "@/i18n";
import { AgentRow } from "./KioskAdmin";

// Players and their videowalls (DECISIONS.md D49). A player is a paired PC/Pi; its screens (1-16)
// sit on a wall grid, each with its shape and what it shows. Everything by drag and drop: a screen
// onto another cell (swap if taken), a dashboard or playlist onto a screen. On touch: tap a screen,
// then a cell. apps/api routes/admin-kiosk.ts.
type Act = (fn: () => Promise<unknown>) => void;
type Player = Data["players"][number];
type Drag = { kind: "screen" | "dashboard" | "playlist" | "clear"; id: string };
const MIME = "application/x-zc8-display";

const PRESETS: [number, number][] = [
  [16, 9],
  [16, 10],
  [21, 9],
  [32, 9],
  [4, 3],
  [1, 1],
];
const input = "rounded border bg-background px-2 py-1.5 text-sm";
const onlineWithin = 3 * 60_000;
// Online = a screen page or its agent spoke recently (pages: every minute; agent: every 15 s).
const recent = (iso: string | null) => !!iso && Date.now() - new Date(iso).getTime() < onlineWithin;
const online = (p: Player) => recent(p.lastSeenAt) || recent(p.agentSeenAt);

function setDrag(e: DragEvent, d: Drag) {
  e.dataTransfer.setData(MIME, JSON.stringify(d));
  e.dataTransfer.effectAllowed = "move";
}
function getDrag(e: DragEvent): Drag | null {
  try {
    return JSON.parse(e.dataTransfer.getData(MIME)) as Drag;
  } catch {
    return null;
  }
}

export function PlayersAdmin({ org, data, act, busy, pairCode }: { org: string; data: Data; act: Act; busy: boolean; pairCode?: string }) {
  const [chosen, setSelected] = useState<string | null>(null);
  const [pairing, setPairing] = useState(!!pairCode || !data.players.length);
  // The chosen player while it exists, else the first one.
  const player = data.players.find((d) => d.id === chosen) ?? data.players[0] ?? null;
  const selected = player?.id ?? null;

  return (
    <div className="space-y-4">
      <TakeoverBar org={org} data={data} player={player} act={act} busy={busy} />
      <div className="grid gap-4 lg:grid-cols-[16rem_1fr]">
        <aside className="space-y-2">
          <Button className="w-full" size="sm" onClick={() => setPairing(true)}>
            <Plus /> {t("kiosk.pairPlayer")}
          </Button>
          <ul className="space-y-1">
            {data.players.map((p) => (
              <li key={p.id}>
                <button
                  type="button"
                  onClick={() => {
                    setSelected(p.id);
                    setPairing(false);
                  }}
                  className={cn("flex w-full items-center gap-2 rounded-lg border px-3 py-2 text-left text-sm hover:bg-muted", p.id === selected && !pairing && "border-primary bg-primary/5")}
                >
                  <span className={cn("size-2.5 shrink-0 rounded-full", online(p) ? "bg-emerald-500" : "bg-muted-foreground/40")} />
                  <span className="min-w-0 flex-1 truncate font-medium">{p.name}</span>
                  <span className="text-xs text-muted-foreground">{t("kiosk.screensCount", { n: p.screens.length })}</span>
                </button>
              </li>
            ))}
          </ul>
          {!data.players.length && <p className="px-1 text-xs text-muted-foreground">{t("kiosk.noPlayers")}</p>}
        </aside>
        <section className="min-w-0">
          {pairing ? (
            <PairPanel
              org={org}
              data={data}
              initialCode={pairCode}
              onCancel={data.players.length ? () => setPairing(false) : undefined}
              onPaired={(id) => {
                setSelected(id);
                setPairing(false);
              }}
            />
          ) : player ? (
            <PlayerPanel key={player.id} org={org} data={data} player={player} act={act} busy={busy} />
          ) : null}
        </section>
      </div>
    </div>
  );
}

// Takeover (D72): one URL on every screen -- all players, or the chosen one -- until "Back to normal".
function TakeoverBar({ org, data, player, act, busy }: { org: string; data: Data; player: Player | null; act: Act; busy: boolean }) {
  const [url, setUrl] = useState("");
  const [label, setLabel] = useState("");
  const [scope, setScope] = useState<"all" | "one">("all");
  const on = data.players.filter((d) => d.takeover);
  if (!data.players.length) return null;
  const base = `/api/orgs/${org}/kiosk/takeover`;
  if (on.length) {
    const urls = [...new Set(on.map((d) => d.takeover!.url))];
    return (
      <section className="flex flex-wrap items-center gap-3 rounded-xl border border-red-500/50 bg-red-500/5 p-3">
        <Radio className="size-4 animate-pulse text-red-600" />
        <div className="min-w-0 flex-1 text-sm">
          <p className="font-medium">{t("kiosk.takeoverOn", { n: on.length, total: data.players.length })}</p>
          <p className="truncate text-xs text-muted-foreground">
            {on[0]!.takeover!.label ? `${on[0]!.takeover!.label} · ` : ""}
            {urls.join(" · ")}
          </p>
        </div>
        <Button size="sm" disabled={busy} onClick={() => act(() => adminCall("DELETE", base))}>
          {t("kiosk.takeoverOff")}
        </Button>
      </section>
    );
  }
  return (
    <form
      className="flex flex-wrap items-end gap-2 rounded-xl border p-3"
      onSubmit={(e) => {
        e.preventDefault();
        const ids = scope === "one" && player ? [player.id] : undefined;
        const n = ids ? 1 : data.players.length;
        if (!confirm(t("kiosk.takeoverConfirm", { n, url }))) return;
        act(() => adminCall("POST", base, { url: url.trim(), label: label.trim() || undefined, displayIds: ids }));
      }}
    >
      <label className="flex min-w-[16rem] flex-1 flex-col gap-1 text-sm">
        <span className="text-xs font-medium text-muted-foreground">{t("kiosk.takeoverUrl")}</span>
        <input required type="url" pattern="https?://.+" className={input} value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://www.youtube.com/embed/…" />
      </label>
      <label className="flex w-48 flex-col gap-1 text-sm">
        <span className="text-xs font-medium text-muted-foreground">{t("kiosk.takeoverLabel")}</span>
        <input className={input} maxLength={120} value={label} onChange={(e) => setLabel(e.target.value)} placeholder={t("kiosk.takeoverLabelPh")} />
      </label>
      <select className={input} value={scope} onChange={(e) => setScope(e.target.value as "all" | "one")}>
        <option value="all">{t("kiosk.takeoverAll", { n: data.players.length })}</option>
        {player && <option value="one">{t("kiosk.takeoverOne", { name: player.name })}</option>}
      </select>
      <Button type="submit" size="sm" disabled={busy || !url.trim()}>
        <Radio /> {t("kiosk.takeoverStart")}
      </Button>
      <p className="w-full text-xs text-muted-foreground">{t("kiosk.takeoverHint")}</p>
    </form>
  );
}

function PairPanel({ org, data, initialCode, onPaired, onCancel }: { org: string; data: Data; initialCode?: string; onPaired: (id: string) => void; onCancel?: () => void }) {
  const [code, setCode] = useState(initialCode ?? "");
  const [name, setName] = useState("");
  const [content, setContent] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <div className="rounded-xl border bg-card p-5 shadow-xs">
      <div className="mb-4 flex items-start justify-between gap-3">
        <div>
          <h2 className="font-semibold">{t("kiosk.pairPlayer")}</h2>
          <p className="mt-1 max-w-2xl text-sm text-muted-foreground">{t("kiosk.pairHelp", { origin: window.location.origin })}</p>
        </div>
        {onCancel && (
          <Button size="icon-sm" variant="ghost" onClick={onCancel} aria-label={t("common.cancel")}>
            <X />
          </Button>
        )}
      </div>
      <form
        className="grid max-w-xl gap-3"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError(null);
          try {
            const [kind, id] = content.split(":");
            const r = (await adminCall("POST", `/api/orgs/${org}/kiosk/pair`, { code: code.replace(/\s/g, ""), name: name.trim(), ...(kind === "d" ? { dashboard_id: id } : kind === "p" ? { playlist_id: id } : {}) })) as { id: string };
            onPaired(r.id);
          } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
          } finally {
            setBusy(false);
          }
        }}
      >
        <label className="grid gap-1 text-xs text-muted-foreground">
          {t("kiosk.code")}
          <input required inputMode="numeric" autoFocus={!initialCode} pattern="\s*\d{3}\s?\d{3}\s*" placeholder="123 456" value={code} onChange={(e) => setCode(e.target.value)} className={cn(input, "w-48 font-mono text-lg tracking-widest text-foreground")} />
        </label>
        <label className="grid gap-1 text-xs text-muted-foreground">
          {t("kiosk.playerName")}
          <input required autoFocus={!!initialCode} placeholder={t("kiosk.namePlaceholder")} value={name} onChange={(e) => setName(e.target.value)} className={cn(input, "text-foreground")} />
        </label>
        <label className="grid gap-1 text-xs text-muted-foreground">
          {t("kiosk.firstContent")}
          <ContentSelect data={data} value={content} onChange={setContent} />
        </label>
        {error && <p className="text-sm text-destructive">{error}</p>}
        <div>
          <Button type="submit" disabled={busy}>
            {t("kiosk.pair.button")}
          </Button>
        </div>
      </form>
    </div>
  );
}

// "d:{id}" = a dashboard, "p:{id}" = a playlist, "a:{page}" = an app page (D76), "" = nothing.
function ContentSelect({ data, value, onChange, className }: { data: Data; value: string; onChange: (v: string) => void; className?: string }) {
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)} className={cn(input, "text-foreground", className)}>
      <option value="">{t("kiosk.nothing")}</option>
      {data.pages.length > 0 && (
        <optgroup label={t("kiosk.appPages")}>
          {data.pages.map((p) => (
            <option key={p} value={`a:${p}`}>
              {kioskPageLabel(p)}
            </option>
          ))}
        </optgroup>
      )}
      {data.dashboards.length > 0 && (
        <optgroup label={t("kiosk.dashboards")}>
          {data.dashboards.map((d) => (
            <option key={d.id} value={`d:${d.id}`}>
              {d.title}
            </option>
          ))}
        </optgroup>
      )}
      {data.playlists.length > 0 && (
        <optgroup label={t("kiosk.playlists")}>
          {data.playlists.map((p) => (
            <option key={p.id} value={`p:${p.id}`}>
              {p.name}
            </option>
          ))}
        </optgroup>
      )}
    </select>
  );
}

const contentValue = (s: Screen) => (s.page ? `a:${s.page}` : s.dashboardId ? `d:${s.dashboardId}` : s.playlistId ? `p:${s.playlistId}` : "");
const contentBody = (v: string) => {
  const [kind, id] = v.split(":");
  return kind === "a" ? { page: id } : kind === "d" ? { dashboard_id: id } : kind === "p" ? { playlist_id: id } : { dashboard_id: null, playlist_id: null, page: null };
};

function PlayerPanel({ org, data, player, act, busy }: { org: string; data: Data; player: Player; act: Act; busy: boolean }) {
  const [sel, setSel] = useState<string | null>(player.screens[0]?.id ?? null);
  const [over, setOver] = useState<string | null>(null);
  const screen = player.screens.find((s) => s.id === sel) ?? null;
  const size = data.wall.size;
  // Show the wall's used extent plus one free row/column to grow into (up to 4 x 4).
  const cols = Math.min(size, Math.max(1, ...player.screens.map((s) => s.col + 1)) + 1);
  const rows = Math.min(size, Math.max(1, ...player.screens.map((s) => s.row + 1)) + 1);
  const at = (col: number, row: number) => player.screens.find((s) => s.col === col && s.row === row);
  const patch = (id: string, body: Record<string, unknown>) => act(() => adminCall("PATCH", `/api/orgs/${org}/screens/${id}`, body));
  const title = (s: Screen) => (s.page ? kioskPageLabel(s.page) : s.dashboardId ? data.dashboards.find((d) => d.id === s.dashboardId)?.title : s.playlistId ? data.playlists.find((p) => p.id === s.playlistId)?.name : null);

  const drop = (e: DragEvent, col: number, row: number) => {
    e.preventDefault();
    setOver(null);
    const d = getDrag(e);
    if (!d) return;
    const target = at(col, row);
    if (d.kind === "screen") {
      if (d.id !== target?.id) patch(d.id, { col, row });
    } else if (target) {
      patch(target.id, d.kind === "dashboard" ? { dashboard_id: d.id } : d.kind === "playlist" ? { playlist_id: d.id } : { dashboard_id: null, playlist_id: null });
      setSel(target.id);
    }
  };

  return (
    <div className="space-y-4">
      <div className="rounded-xl border bg-card p-4 shadow-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <PlayerName org={org} player={player} act={act} />
          <Button size="xs" variant="destructive" disabled={busy} onClick={() => confirm(t("kiosk.disconnectConfirm", { name: player.name })) && act(() => adminCall("DELETE", `/api/orgs/${org}/kiosk/${player.id}`))}>
            {t("kiosk.disconnect")}
          </Button>
        </div>
        <AgentRow org={org} d={player} />
      </div>

      <div className="grid gap-4 xl:grid-cols-[1fr_15rem]">
        <div className="rounded-xl border bg-card p-4 shadow-xs">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <h3 className="font-semibold">{t("kiosk.wall")}</h3>
            <span className="text-xs text-muted-foreground">{t("kiosk.wallHint")}</span>
          </div>
          <div className="grid gap-2" style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}>
            {Array.from({ length: rows * cols }, (_, i) => {
              const col = i % cols;
              const row = Math.floor(i / cols);
              const s = at(col, row);
              const key = `${col}:${row}`;
              return (
                <div
                  key={key}
                  onDragOver={(e) => {
                    e.preventDefault();
                    setOver(key);
                  }}
                  onDragLeave={() => setOver((o) => (o === key ? null : o))}
                  onDrop={(e) => drop(e, col, row)}
                  onClick={() => {
                    // touch: tap a screen, then an empty cell, to move it there
                    if (!s && screen) patch(screen.id, { col, row });
                  }}
                  className={cn("flex h-44 min-w-0 items-center justify-center rounded-lg border-2 border-dashed p-2 transition-colors", over === key ? "border-primary bg-primary/10" : "border-transparent bg-muted/40")}
                >
                  {s ? (
                    <ScreenTile s={s} title={title(s)} selected={s.id === sel} onSelect={() => setSel(s.id)} />
                  ) : (
                    player.screens.length < data.wall.maxScreens && (
                      <button
                        type="button"
                        className="flex flex-col items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
                        onClick={(e) => {
                          e.stopPropagation();
                          act(() => adminCall("POST", `/api/orgs/${org}/kiosk/${player.id}/screens`, { col, row }));
                        }}
                      >
                        <Plus className="size-5" /> {t("kiosk.addScreen")}
                      </button>
                    )
                  )}
                </div>
              );
            })}
          </div>
        </div>
        <Palette data={data} />
      </div>

      {screen && <Inspector key={screen.id} org={org} data={data} player={player} screen={screen} patch={patch} act={act} />}
    </div>
  );
}

function PlayerName({ org, player, act }: { org: string; player: Player; act: Act }) {
  const [name, setName] = useState(player.name);
  return (
    <input
      value={name}
      onChange={(e) => setName(e.target.value)}
      onBlur={() => name.trim() && name !== player.name && act(() => adminCall("PATCH", `/api/orgs/${org}/kiosk/${player.id}`, { name: name.trim() }))}
      aria-label={t("kiosk.playerName")}
      className="w-full min-w-0 max-w-xl flex-1 rounded border border-transparent bg-transparent px-1 text-lg font-semibold hover:border-border focus:border-border"
    />
  );
}

// A screen drawn in its real shape (aspect + orientation), draggable.
function ScreenTile({ s, title, selected, onSelect }: { s: Screen; title: string | null | undefined; selected: boolean; onSelect: () => void }) {
  const portrait = s.orientation === "portrait";
  const ratio = portrait ? `${s.aspectH} / ${s.aspectW}` : `${s.aspectW} / ${s.aspectH}`;
  return (
    <button
      type="button"
      draggable
      onDragStart={(e) => setDrag(e, { kind: "screen", id: s.id })}
      onClick={(e) => {
        e.stopPropagation();
        onSelect();
      }}
      // Sized by the cell and its aspect only (min-w-0: its text must never widen it).
      style={{ aspectRatio: ratio, ...(portrait || s.aspectW / s.aspectH < 1.2 ? { height: "100%", width: "auto" } : { width: "100%", height: "auto" }) }}
      className={cn(
        "flex min-h-0 min-w-0 max-h-full max-w-full cursor-grab flex-col items-center justify-center gap-0.5 overflow-hidden rounded-md border-4 border-slate-800 bg-slate-900 p-1 text-center text-white shadow-sm active:cursor-grabbing [&>span]:w-full [&>span]:truncate",
        selected && "ring-2 ring-primary ring-offset-2 ring-offset-background",
      )}
    >
      <span className="text-xs font-semibold">{s.name}</span>
      <span className={cn("text-[11px]", title ? "text-sky-300" : "text-white/40")}>{title ?? t("kiosk.dropHere")}</span>
      <span className="text-[10px] text-white/40">
        {s.aspectW}:{s.aspectH}
        {s.rotation ? ` · ${s.rotation}°` : ""}
      </span>
    </button>
  );
}

function Chip({ d, icon, children }: { d: Drag; icon: ReactNode; children: ReactNode }) {
  return (
    <li>
      <span draggable onDragStart={(e) => setDrag(e, d)} className="flex cursor-grab items-center gap-2 rounded-md border bg-background px-2 py-1.5 text-sm hover:bg-muted active:cursor-grabbing">
        {icon}
        <span className="min-w-0 truncate">{children}</span>
      </span>
    </li>
  );
}

function Palette({ data }: { data: Data }) {
  return (
    <aside className="rounded-xl border bg-card p-4 shadow-xs">
      <h3 className="font-semibold">{t("kiosk.content")}</h3>
      <p className="mb-3 text-xs text-muted-foreground">{t("kiosk.paletteHint")}</p>
      <h4 className="mb-1 text-xs font-medium uppercase text-muted-foreground">{t("kiosk.dashboards")}</h4>
      <ul className="mb-3 space-y-1">
        {data.dashboards.map((d) => (
          <Chip key={d.id} d={{ kind: "dashboard", id: d.id }} icon={<LayoutDashboard className="size-4 shrink-0 text-primary" />}>
            {d.title}
          </Chip>
        ))}
        {!data.dashboards.length && <li className="text-xs text-muted-foreground">{t("kiosk.noDashboardsYet")}</li>}
      </ul>
      <h4 className="mb-1 text-xs font-medium uppercase text-muted-foreground">{t("kiosk.playlists")}</h4>
      <ul className="mb-3 space-y-1">
        {data.playlists.map((p) => (
          <Chip key={p.id} d={{ kind: "playlist", id: p.id }} icon={<ListVideo className="size-4 shrink-0 text-violet-500" />}>
            {p.name}
          </Chip>
        ))}
        {!data.playlists.length && <li className="text-xs text-muted-foreground">{t("kiosk.noPlaylistsYet")}</li>}
      </ul>
      <ul>
        <Chip d={{ kind: "clear", id: "" }} icon={<X className="size-4 shrink-0 text-muted-foreground" />}>
          {t("kiosk.nothing")}
        </Chip>
      </ul>
    </aside>
  );
}

function Inspector({ org, data, player, screen: s, patch, act }: { org: string; data: Data; player: Player; screen: Screen; patch: (id: string, b: Record<string, unknown>) => void; act: Act }) {
  const [name, setName] = useState(s.name);
  const preset = PRESETS.some(([w, h]) => w === s.aspectW && h === s.aspectH);
  const [custom, setCustom] = useState(!preset);
  const [cw, setCw] = useState(String(s.aspectW));
  const [ch, setCh] = useState(String(s.aspectH));
  const link = `${window.location.origin}/d/${s.id}`;
  const monitors = useMemo(() => [...player.monitors].sort((a, b) => a.y - b.y || a.x - b.x), [player.monitors]);
  const field = "grid gap-1 text-xs text-muted-foreground";
  return (
    <div className="rounded-xl border bg-card p-4 shadow-xs">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 font-semibold">
          <MonitorIcon className="size-4 text-primary" /> {s.name}
        </h3>
        <div className="flex items-center gap-1">
          <code className="hidden rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground sm:inline">/d/{s.id}</code>
          <Button size="icon-xs" variant="ghost" onClick={() => void navigator.clipboard.writeText(link)} aria-label={t("common.copy")} title={t("kiosk.copyLink")}>
            <Copy />
          </Button>
          <a href={link} target="_blank" rel="noreferrer" aria-label={t("kiosk.openScreen")} title={t("kiosk.openScreen")} className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground [&_svg]:size-3.5">
            <ExternalLink />
          </a>
          <Button size="icon-xs" variant="ghost" onClick={() => confirm(t("kiosk.removeScreenConfirm", { name: s.name })) && act(() => adminCall("DELETE", `/api/orgs/${org}/screens/${s.id}`))} aria-label={t("kiosk.removeScreen")}>
            <Trash2 />
          </Button>
        </div>
      </div>
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        <label className={field}>
          {t("kiosk.screenName")}
          <input value={name} onChange={(e) => setName(e.target.value)} onBlur={() => name.trim() && name !== s.name && patch(s.id, { name: name.trim() })} className={cn(input, "text-foreground")} />
        </label>
        <label className={field}>
          {t("kiosk.shows")}
          <ContentSelect data={data} value={contentValue(s)} onChange={(v) => patch(s.id, contentBody(v))} />
        </label>
        <label className={field}>
          {t("kiosk.output")}
          <select value={s.monitor ?? ""} onChange={(e) => patch(s.id, { monitor: e.target.value === "" ? null : Number(e.target.value) })} className={cn(input, "text-foreground")}>
            <option value="">{t("kiosk.outputAuto")}</option>
            {(monitors.length ? monitors : Array.from({ length: data.wall.maxScreens }, () => null)).map((m, i) => (
              <option key={i} value={i}>
                {m ? `${i + 1} · ${m.name ?? ""} ${m.width}×${m.height}` : t("kiosk.outputN", { n: i + 1 })}
              </option>
            ))}
          </select>
        </label>
        <div className={cn(field, "md:col-span-2")}>
          {t("kiosk.shape")}
          <div className="flex flex-wrap gap-1">
            {PRESETS.map(([w, h]) => (
              <Button
                key={`${w}:${h}`}
                type="button"
                size="xs"
                variant={!custom && s.aspectW === w && s.aspectH === h ? "default" : "outline"}
                onClick={() => {
                  setCustom(false);
                  patch(s.id, { aspect_w: w, aspect_h: h });
                }}
              >
                {w}:{h}
              </Button>
            ))}
            <Button type="button" size="xs" variant={custom ? "default" : "outline"} onClick={() => setCustom(true)}>
              {t("kiosk.custom")}
            </Button>
            {custom && (
              <span className="flex items-center gap-1">
                <input value={cw} onChange={(e) => setCw(e.target.value.replace(/\D/g, ""))} className={cn(input, "w-14 text-foreground")} aria-label={t("kiosk.width")} />:
                <input value={ch} onChange={(e) => setCh(e.target.value.replace(/\D/g, ""))} className={cn(input, "w-14 text-foreground")} aria-label={t("kiosk.height")} />
                <Button type="button" size="xs" onClick={() => Number(cw) > 0 && Number(ch) > 0 && patch(s.id, { aspect_w: Math.min(100, Number(cw)), aspect_h: Math.min(100, Number(ch)) })}>
                  OK
                </Button>
              </span>
            )}
          </div>
        </div>
        <div className={field}>
          {t("kiosk.orientation")}
          <div className="flex gap-1">
            {(["landscape", "portrait"] as const).map((o) => (
              <Button key={o} type="button" size="xs" variant={s.orientation === o ? "default" : "outline"} onClick={() => patch(s.id, { orientation: o })}>
                {o === "landscape" ? <RectangleHorizontal /> : <RectangleVertical />} {t(`kiosk.${o}`)}
              </Button>
            ))}
          </div>
        </div>
        <label className={field}>
          <span title={t("kiosk.rotationHelp")}>{t("kiosk.rotation")}</span>
          <select value={s.rotation} onChange={(e) => patch(s.id, { rotation: Number(e.target.value) })} className={cn(input, "text-foreground")}>
            {[0, 90, 180, 270].map((r) => (
              <option key={r} value={r}>
                {r ? `${r}°` : t("kiosk.noRotation")}
              </option>
            ))}
          </select>
        </label>
      </div>
    </div>
  );
}
