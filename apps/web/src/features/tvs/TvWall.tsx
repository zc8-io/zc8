import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Cctv, ChevronLeft, ChevronRight, Expand, Grid2x2, Grid3x3, LayoutGrid, Maximize, Pause, Pencil, Play, Plus, Share2, Square, Trash2, X } from "lucide-react";
import { StreamFeed } from "./StreamFeed";
import { ShareStream } from "./ShareStream";
import { SrtLinks } from "./SrtLinks";
import type { LucideIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { TeamViewBar } from "@/components/TeamViewBar";
import { STREAM_KINDS, tvCall, streamReadingsQuery, streamsQuery, type Stream, type StreamKind, type StreamsView, type AgentOption } from "@/lib/tvs";
import { fmtDate, fmtNumber, fmtTime, t } from "@/i18n";

// Cameras (/{org}/{team}/cameras; DECISIONS.md D27): a security video wall. Layouts 1, 2x2, 3x3,
// 4x4 and "focus" (one big + five small); pages when there are more cameras than tiles, with an
// optional automatic tour. Click a tile to focus it, double-click for fullscreen. Sources must be
// browser-playable (HLS, MJPEG, JPEG snapshots, an embeddable player) -- RTSP cameras go through
// a gateway such as go2rtc or MediaMTX.

type Layout = "1" | "4" | "9" | "16" | "focus";
const LAYOUTS: { id: Layout; icon: LucideIcon; tiles: number }[] = [
  { id: "1", icon: Square, tiles: 1 },
  { id: "4", icon: Grid2x2, tiles: 4 },
  { id: "9", icon: Grid3x3, tiles: 9 },
  { id: "16", icon: LayoutGrid, tiles: 16 },
  { id: "focus", icon: Expand, tiles: 6 },
];
const GRID: Record<Layout, string> = {
  "1": "grid-cols-1 grid-rows-1",
  "4": "grid-cols-2 grid-rows-2",
  "9": "grid-cols-3 grid-rows-3",
  "16": "grid-cols-4 grid-rows-4",
  focus: "grid-cols-3 grid-rows-3",
};
const STORE = "zc8.cameras.layout";

function useClock() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(id);
  }, []);
  return now;
}

function Tile({ camera, big, onFocus, readings }: { camera: Stream | null; big?: boolean; onFocus?: () => void; readings?: { type: string; v: number }[] }) {
  const box = useRef<HTMLDivElement>(null);
  const now = useClock();
  if (!camera) return <div className="flex items-center justify-center rounded-md bg-black/60 text-xs text-white/30">—</div>;
  return (
    <div
      ref={box}
      className={`group relative overflow-hidden rounded-md bg-black ${big ? "col-span-2 row-span-2" : ""}`}
      onClick={onFocus}
      onDoubleClick={() => void box.current?.requestFullscreen?.()}
    >
      {camera.enabled ? (
        <StreamFeed key={`${camera.kind}|${camera.url}`} camera={camera} />
      ) : (
        <div className="flex h-full items-center justify-center text-xs text-white/50">{t("tvs.disabled")}</div>
      )}
      <div className="pointer-events-none absolute inset-x-0 top-0 flex items-start justify-between bg-gradient-to-b from-black/70 to-transparent px-2 py-1.5 text-xs text-white">
        <span className="flex items-center gap-1.5 font-medium">
          <span className="size-2 animate-pulse rounded-full bg-red-500" />
          {camera.name}
        </span>
        <span className="tabular-nums text-white/80">
          {fmtDate(now)} {fmtTime(now)}
        </span>
      </div>
      {camera.location && <div className="pointer-events-none absolute bottom-1.5 left-2 rounded bg-black/50 px-1.5 py-0.5 text-[11px] text-white/80">{camera.location}</div>}
      {/* The camera's data (its linked device, D43): people counted and the like, over the video. */}
      {!!readings?.length && (
        <div className="pointer-events-none absolute right-2 top-7 flex flex-col items-end gap-0.5">
          {readings.slice(0, 4).map((r) => (
            <span key={r.type} className="rounded bg-black/60 px-1.5 py-0.5 text-[11px] tabular-nums text-white">
              {r.type} <b>{fmtNumber(r.v)}</b>
            </span>
          ))}
        </div>
      )}
      <button
        type="button"
        className="absolute bottom-1.5 right-1.5 rounded bg-black/50 p-1 text-white opacity-0 transition-opacity group-hover:opacity-100"
        aria-label={t("tvs.fullscreen")}
        onClick={(e) => {
          e.stopPropagation();
          void box.current?.requestFullscreen?.();
        }}
      >
        <Maximize className="size-4" />
      </button>
    </div>
  );
}

export function TvWall({ org, team }: { org: string; team: string | undefined }) {
  const { data, isPending, error } = useQuery(streamsQuery(org, team));
  const { data: readings } = useQuery({ ...streamReadingsQuery(org, team), enabled: !!data?.cameras.some((c) => c.deviceId) });
  const [layout, setLayout] = useState<Layout>(() => {
    try {
      return (localStorage.getItem(STORE) as Layout) || "9";
    } catch {
      return "9";
    }
  });
  const [page, setPage] = useState(0);
  const [focus, setFocus] = useState<string | null>(null);
  const [touring, setTouring] = useState(false);
  const [managing, setManaging] = useState(false);
  const [sharing, setSharing] = useState<Stream | null>(null);
  const wall = useRef<HTMLDivElement>(null);
  const cams = (data?.cameras ?? []).filter((c) => c.enabled || managing);
  const tiles = LAYOUTS.find((l) => l.id === layout)!.tiles;
  const pages = Math.max(1, Math.ceil(cams.length / tiles));
  const current = Math.min(page, pages - 1);

  useEffect(() => {
    try {
      localStorage.setItem(STORE, layout);
    } catch {
      // per-viewer convenience only
    }
  }, [layout]);
  useEffect(() => {
    if (!touring || pages < 2) return;
    const id = setInterval(() => setPage((p) => (p + 1) % pages), 15_000);
    return () => clearInterval(id);
  }, [touring, pages]);

  let shown = cams.slice(current * tiles, current * tiles + tiles);
  if (layout === "focus" && focus) {
    const f = cams.find((c) => c.id === focus);
    if (f) shown = [f, ...cams.filter((c) => c.id !== focus)].slice(0, tiles);
  }

  return (
    <main className="flex h-[calc(100dvh-49px)] flex-col gap-2 p-3">
      <header className="flex flex-wrap items-center gap-2">
        <Cctv className="size-5 text-primary" />
        <h1 className="font-semibold">{t("apps.tvs")}</h1>
        <span className="text-xs text-muted-foreground">{t("tvs.count", { n: cams.length })}</span>
        <div className="ml-auto flex flex-wrap items-center gap-1">
          {LAYOUTS.map((l) => (
            <Button key={l.id} size="icon-sm" variant={layout === l.id ? "default" : "ghost"} onClick={() => (setLayout(l.id), setPage(0))} title={t(l.id === "focus" ? "tvs.layout.focus" : `tvs.layout.l${l.id}`)}>
              <l.icon className="size-4" />
            </Button>
          ))}
          <span className="mx-1 h-5 w-px bg-border" />
          <Button size="icon-sm" variant="ghost" disabled={pages < 2} onClick={() => setPage((current - 1 + pages) % pages)} aria-label={t("tvs.prev")}>
            <ChevronLeft className="size-4" />
          </Button>
          <span className="w-12 text-center text-xs tabular-nums text-muted-foreground">
            {current + 1}/{pages}
          </span>
          <Button size="icon-sm" variant="ghost" disabled={pages < 2} onClick={() => setPage((current + 1) % pages)} aria-label={t("tvs.next")}>
            <ChevronRight className="size-4" />
          </Button>
          <Button size="sm" variant={touring ? "default" : "outline"} disabled={pages < 2} onClick={() => setTouring(!touring)}>
            {touring ? <Pause className="size-4" /> : <Play className="size-4" />} {t("tvs.tour")}
          </Button>
          <Button size="sm" variant="outline" onClick={() => void wall.current?.requestFullscreen?.()}>
            <Maximize className="size-4" /> {t("tvs.fullscreen")}
          </Button>
          {data?.canManage && (
            <Button size="sm" variant={managing ? "default" : "outline"} onClick={() => setManaging(!managing)}>
              <Pencil className="size-4" /> {t("tvs.manage")}
            </Button>
          )}
        </div>
      </header>
      <TeamViewBar org={org} app="tvs" team={team} />
      {error && <p className="text-sm text-destructive">{error.message}</p>}
      <div className="flex min-h-0 flex-1 gap-3">
        <div ref={wall} className={`grid min-h-0 flex-1 gap-1.5 rounded-lg bg-slate-950 p-1.5 ${GRID[layout]}`}>
          {isPending && <div className="col-span-full flex items-center justify-center text-sm text-white/60">{t("common.loading")}</div>}
          {!isPending && cams.length === 0 && (
            <div className="col-span-full row-span-full flex flex-col items-center justify-center gap-2 text-center text-sm text-white/60">
              <Cctv className="size-10" />
              {data?.canManage ? t("tvs.emptyManage") : t("tvs.empty")}
            </div>
          )}
          {cams.length > 0 &&
            Array.from({ length: layout === "focus" ? 6 : tiles }, (_, i) => shown[i] ?? null).map((c, i) => (
              <Tile key={c?.id ?? `empty-${i}`} camera={c} big={layout === "focus" && i === 0} onFocus={c ? () => setFocus(c.id) : undefined} readings={c ? readings?.[c.id] : undefined} />
            ))}
        </div>
        {sharing ? (
          <ShareStream org={org} team={team} camera={sharing} onClose={() => setSharing(null)} />
        ) : (
          managing && data?.canManage && <Manage org={org} team={team} view={data} cameras={data.cameras.filter((c) => c.canManage !== false)} agents={data.agents ?? []} onClose={() => setManaging(false)} onShare={setSharing} />
        )}
      </div>
    </main>
  );
}

const emptyForm = { name: "", location: "", kind: "hls" as StreamKind, url: "", snapshotIntervalSec: 5, agentId: "", teamId: "", restricted: false, deviceId: "" };

// Who runs a camera and who sees it (D43): in a team's view a new camera is that team's and only that
// team sees it; elsewhere it's the org's, open to everyone with the app, unless restricted.
function Manage({ org, team, view, cameras, agents, onClose, onShare }: { org: string; team: string | undefined; view: StreamsView; cameras: Stream[]; agents: AgentOption[]; onClose: () => void; onShare: (c: Stream) => void }) {
  const queryClient = useQueryClient();
  const viewTeamId = view.team && view.owners.teams.some((tm) => tm.id === view.team!.id) ? view.team.id : "";
  const empty = { ...emptyForm, teamId: viewTeamId || (view.owners.org ? "" : (view.owners.teams[0]?.id ?? "")), restricted: !!viewTeamId };
  const [form, setForm] = useState(empty);
  const [editing, setEditing] = useState<string | null>(null);
  const [srtOf, setSrtOf] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = useMutation({
    mutationFn: (fn: () => Promise<unknown>) => fn(),
    onMutate: () => setError(null),
    onError: (e) => setError(e instanceof Error ? e.message : String(e)),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ["cameras", org] }),
  });
  const input = "w-full rounded border bg-background px-2 py-1.5 text-sm";
  const submit = () => {
    // An RTSP camera's URL comes back without its credentials: unless it was retyped, don't send it
    // (the stored, encrypted source stays as it is).
    const orig = editing ? cameras.find((c) => c.id === editing) : undefined;
    const keepSource = !!orig && orig.kind === "rtsp" && form.kind === "rtsp" && form.url === orig.url;
    const body = {
      name: form.name,
      location: form.location || null,
      kind: form.kind,
      ...(keepSource || form.kind === "srt" ? {} : { url: form.url }),
      snapshotIntervalSec: form.snapshotIntervalSec,
      agentId: form.kind === "rtsp" || form.kind === "srt" ? form.agentId || null : null,
      teamId: form.teamId || null,
      visibility: form.restricted && form.teamId ? "team" : "org",
      deviceId: form.deviceId || null,
    };
    run.mutate(() => tvCall(org, team, editing ? "PATCH" : "POST", editing, body), {
      onSuccess: () => {
        setForm(empty);
        setEditing(null);
      },
    });
  };
  return (
    <aside className="w-80 shrink-0 overflow-y-auto rounded-lg border bg-card p-3">
      <div className="mb-2 flex items-center justify-between">
        <h2 className="font-semibold">{editing ? t("tvs.edit") : t("tvs.add")}</h2>
        <button type="button" onClick={onClose} aria-label={t("common.close")} className="rounded p-1 hover:bg-muted">
          <X className="size-4" />
        </button>
      </div>
      <form
        className="flex flex-col gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <input required value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder={t("tvs.name")} className={input} maxLength={80} />
        <input value={form.location} onChange={(e) => setForm({ ...form, location: e.target.value })} placeholder={t("tvs.location")} className={input} maxLength={120} />
        <select value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value as StreamKind })} className={input}>
          {STREAM_KINDS.map((k) => (
            <option key={k} value={k}>{t(`tvs.kind.${k}`)}</option>
          ))}
        </select>
        {form.kind === "srt" ? (
          <p className="text-xs text-muted-foreground">{t("tvs.srt.formHint")}</p>
        ) : (
          <input required type="url" value={form.url} onChange={(e) => setForm({ ...form, url: e.target.value })} placeholder={t(`tvs.urlHint.${form.kind}`)} className={input} />
        )}
        {(form.kind === "rtsp" || form.kind === "srt") && (
          <label className="grid gap-1 text-xs text-muted-foreground">
            {t("tvs.gateway")}
            <select value={form.agentId} onChange={(e) => setForm({ ...form, agentId: e.target.value })} className={input}>
              <option value="">{t("tvs.gatewayAuto")}</option>
              {agents.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.name}
                  {g.site ? ` · ${g.site}` : ""}
                  {g.shared ? ` (${t("tvs.gatewayShared")})` : ""}
                  {g.online ? "" : ` · ${t("tvs.gatewayOffline")}`}
                </option>
              ))}
            </select>
            {agents.length === 0 && <span className="text-destructive">{t("tvs.noGateway")}</span>}
          </label>
        )}
        {form.kind === "snapshot" && (
          <label className="flex items-center gap-2 text-xs text-muted-foreground">
            {t("tvs.every")}
            <input type="number" min={1} max={3600} value={form.snapshotIntervalSec} onChange={(e) => setForm({ ...form, snapshotIntervalSec: Number(e.target.value) || 5 })} className="w-20 rounded border bg-background px-2 py-1 text-sm" />
            s
          </label>
        )}
        <label className="grid gap-1 text-xs text-muted-foreground">
          {t("tvs.owner")}
          <select value={form.teamId} onChange={(e) => setForm({ ...form, teamId: e.target.value, restricted: e.target.value ? form.restricted : false })} className={input}>
            {(view.owners.org || !form.teamId) && <option value="">{t("tvs.ownerOrg")}</option>}
            {view.owners.teams.map((tm) => (
              <option key={tm.id} value={tm.id}>{tm.slug}</option>
            ))}
          </select>
        </label>
        {form.teamId && (
          <label className="flex items-center gap-2 text-xs" title={t("tvs.restrictHelp")}>
            <input type="checkbox" checked={form.restricted} onChange={(e) => setForm({ ...form, restricted: e.target.checked })} /> {t("tvs.restrict")}
          </label>
        )}
        <label className="grid gap-1 text-xs text-muted-foreground">
          {t("tvs.dataDevice")}
          <select value={form.deviceId} onChange={(e) => setForm({ ...form, deviceId: e.target.value })} className={input}>
            <option value="">{t("tvs.noDataDevice")}</option>
            {view.devices.map((d) => (
              <option key={d.id} value={d.id}>{d.label}</option>
            ))}
          </select>
          <span>{t("tvs.dataDeviceHelp")}</span>
        </label>
        <p className="text-xs text-muted-foreground">{t("tvs.rtspHelp")}</p>
        {error && <p className="text-sm text-destructive">{error}</p>}
        <div className="flex gap-2">
          <Button type="submit" size="sm" disabled={run.isPending}>
            <Plus className="size-4" /> {editing ? t("common.save") : t("tvs.add")}
          </Button>
          {editing && (
            <Button type="button" size="sm" variant="outline" onClick={() => (setEditing(null), setForm(empty))}>
              {t("common.cancel")}
            </Button>
          )}
        </div>
      </form>
      <ul className="mt-4 divide-y text-sm">
        {cameras.map((c) => (
          <li key={c.id} className="flex flex-wrap items-center gap-2 py-2">
            <input
              type="checkbox"
              checked={c.enabled}
              aria-label={t("prov.enabled")}
              onChange={() => run.mutate(() => tvCall(org, team, "PATCH", c.id, { enabled: !c.enabled }))}
            />
            <span className="min-w-0 flex-1">
              <span className="block truncate font-medium">{c.name}</span>
              <span className="block truncate text-xs text-muted-foreground">
                {t(`tvs.kind.${c.kind}`)}
                {c.location ? ` · ${c.location}` : ""}
                {c.team ? ` · ${c.team}` : ""}
                {c.visibility === "team" ? ` · ${t("tvs.teamOnly")}` : ""}
              </span>
            </span>
            {(c.kind === "rtsp" || c.kind === "drone" || c.kind === "srt") && (
              <button type="button" className="rounded p-1 text-muted-foreground hover:bg-muted" aria-label={t("tvs.share.button")} title={t("tvs.share.button")} onClick={() => onShare(c)}>
                <Share2 className="size-3.5" />
              </button>
            )}
            {(c.kind === "rtsp" || c.kind === "drone" || c.kind === "srt") && c.canManage && (
              <button type="button" className={`rounded px-1 text-[10px] font-semibold ${srtOf === c.id ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-muted"}`} title={t("tvs.srt.button")} onClick={() => setSrtOf(srtOf === c.id ? null : c.id)}>
                SRT
              </button>
            )}
            {c.kind !== "drone" && (
            <button
              type="button"
              className="rounded p-1 text-muted-foreground hover:bg-muted"
              aria-label={t("common.edit")}
              onClick={() => {
                setEditing(c.id);
                setForm({ name: c.name, location: c.location ?? "", kind: c.kind, url: c.url, snapshotIntervalSec: c.snapshotIntervalSec, agentId: c.agentId ?? "", teamId: c.teamId ?? "", restricted: c.visibility === "team", deviceId: c.deviceId ?? "" });
              }}
            >
              <Pencil className="size-3.5" />
            </button>
            )}
            <button
              type="button"
              className="rounded p-1 text-muted-foreground hover:text-destructive"
              aria-label={t("common.delete")}
              onClick={() => confirm(t("tvs.deleteConfirm", { name: c.name })) && run.mutate(() => tvCall(org, team, "DELETE", c.id))}
            >
              <Trash2 className="size-3.5" />
            </button>
            {srtOf === c.id && (
              <div className="basis-full">
                <SrtLinks org={org} team={team} id={c.id} />
              </div>
            )}
          </li>
        ))}
      </ul>
    </aside>
  );
}
