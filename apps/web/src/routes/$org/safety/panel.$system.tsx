import { useState } from "react";
import { createFileRoute, Link, notFound } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Copy, Link2, Maximize, MonitorPlay, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { API_URL, apiFetch } from "@/lib/api";
import { panelTitle, SafetyPanel, type PanelSystem } from "@/features/safety/SafetyPanel";
import { fmtDateTime, t } from "@/i18n";

// The Safety app's lobby panel as a page (DECISIONS.md D76; was the anonymous /public/tv/work|visitors).
// The panel itself fills the screen; the bar on top -- hidden in full screen -- shares it:
//   public link   committees.panel_shares -> /s/{token} (shown once, revocable)
//   on a kiosk    appends the panel page to a Kiosk playlist (org owners/admins: the Kiosk app's editors)
export const Route = createFileRoute("/$org/safety/panel/$system")({
  beforeLoad: ({ params }) => {
    if (params.system !== "work" && params.system !== "public") throw notFound();
  },
  // ?ano=2026&mes=5: an earlier month (the work page links its month here)
  validateSearch: (s: Record<string, unknown>): { ano?: number; mes?: number } => ({ ano: s.ano ? Number(s.ano) : undefined, mes: s.mes ? Math.min(12, Math.max(1, Number(s.mes))) : undefined }),
  component: PanelPage,
  head: ({ params }) => ({ meta: [{ title: `${panelTitle(params.system === "public" ? "public" : "work")} | zc8` }] }),
});

type Share = { id: string; system: PanelSystem; label: string | null; createdAt: string; expiresAt: string | null; revokedAt: string | null };

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await apiFetch(`${API_URL}${path}`, { method, headers: body ? { "content-type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined });
  const j = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!res.ok) throw new Error(j?.error ?? `${res.status}`);
  return j as T;
}

function PanelPage() {
  const { org, system: sys } = Route.useParams();
  const system = sys as PanelSystem;
  const { ano, mes } = Route.useSearch();
  const [open, setOpen] = useState<"share" | "kiosk" | null>(null);
  return (
    <div className="flex h-[calc(100dvh-4rem)] flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b px-4 py-2 text-sm">
        <Link to="/$org/safety" params={{ org }} className="font-semibold text-primary hover:underline">
          ← {t("apps.safety")}
        </Link>
        <span className="flex-1 truncate text-muted-foreground">{panelTitle(system)}</span>
        <Button size="sm" variant="outline" onClick={() => setOpen(open === "share" ? null : "share")}>
          <Link2 /> {t("safety.share.link")}
        </Button>
        <Button size="sm" variant="outline" onClick={() => setOpen(open === "kiosk" ? null : "kiosk")}>
          <MonitorPlay /> {t("safety.share.kiosk")}
        </Button>
        <Button size="sm" variant="ghost" onClick={() => void document.getElementById("safety-panel")?.requestFullscreen?.()} aria-label={t("safety.share.fullscreen")}>
          <Maximize />
        </Button>
      </div>
      {open === "share" && <Shares system={system} onClose={() => setOpen(null)} />}
      {open === "kiosk" && <ToKiosk org={org} system={system} onClose={() => setOpen(null)} />}
      <div id="safety-panel" className="min-h-0 flex-1 bg-background">
        <SafetyPanel system={system} ano={ano} mes={mes} />
      </div>
    </div>
  );
}

function Bar({ children, onClose }: { children: React.ReactNode; onClose: () => void }) {
  return (
    <div className="relative space-y-2 border-b bg-muted/30 px-4 py-3 text-sm">
      <button type="button" className="absolute right-3 top-3 text-muted-foreground hover:text-foreground" onClick={onClose} aria-label={t("common.close")}>
        <X className="size-4" />
      </button>
      {children}
    </div>
  );
}

function Shares({ system, onClose }: { system: PanelSystem; onClose: () => void }) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["safety", "shares"], queryFn: () => call<{ shares: Share[] }>("GET", "/api/safety/shares") });
  const [label, setLabel] = useState("");
  const [fresh, setFresh] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = useMutation({
    mutationFn: (fn: () => Promise<unknown>) => fn(),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["safety", "shares"] }),
    onError: (e) => setError((e as Error).message),
  });
  const list = (q.data?.shares ?? []).filter((s) => s.system === system && !s.revokedAt);
  const url = fresh ? `${window.location.origin}/s/${fresh}` : null;
  return (
    <Bar onClose={onClose}>
      <p className="pr-6 text-muted-foreground">{t("safety.share.hint")}</p>
      <form
        className="flex flex-wrap gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          setError(null);
          run.mutate(async () => {
            const r = await call<{ token: string }>("POST", "/api/safety/shares", { system, ...(label.trim() ? { label: label.trim() } : {}) });
            setFresh(r.token);
            setLabel("");
          });
        }}
      >
        <input className="w-64 rounded-md border bg-background px-2.5 py-1.5" maxLength={80} placeholder={t("safety.share.labelPh")} value={label} onChange={(e) => setLabel(e.target.value)} />
        <Button type="submit" size="sm" disabled={run.isPending}>
          {t("safety.share.create")}
        </Button>
      </form>
      {url && (
        <div className="flex flex-wrap items-center gap-2 rounded-md border bg-background px-2 py-1.5">
          <code className="min-w-0 flex-1 truncate">{url}</code>
          <Button size="xs" variant="outline" onClick={() => void navigator.clipboard?.writeText(url)}>
            <Copy /> {t("tvAgents.copy")}
          </Button>
          <span className="w-full text-xs text-muted-foreground">{t("safety.share.once")}</span>
        </div>
      )}
      {error && <p className="text-destructive">{error}</p>}
      {list.length > 0 && (
        <ul className="divide-y rounded-md border bg-background">
          {list.map((s) => (
            <li key={s.id} className="flex items-center gap-2 px-2 py-1">
              <span className="flex-1">{s.label ?? t("safety.share.unnamed")}</span>
              <span className="text-xs text-muted-foreground">{fmtDateTime(s.createdAt)}</span>
              <Button size="xs" variant="ghost" className="text-destructive" disabled={run.isPending} onClick={() => window.confirm(t("safety.share.revokeConfirm")) && run.mutate(() => call("DELETE", `/api/safety/shares/${s.id}`))}>
                {t("safety.share.revoke")}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </Bar>
  );
}

type KioskData = { playlists: { id: string; name: string; items: { dashboardId: string | null; page: string | null; durationSec: number }[] }[] };

function ToKiosk({ org, system, onClose }: { org: string; system: PanelSystem; onClose: () => void }) {
  const page = `safety/${system}`;
  const q = useQuery({ queryKey: ["kiosk-admin", org, "for-safety"], queryFn: () => call<KioskData>("GET", `/api/orgs/${org}/admin/kiosk`), retry: false });
  const [playlist, setPlaylist] = useState("");
  const [seconds, setSeconds] = useState(30);
  const [note, setNote] = useState<string | null>(null);
  const add = useMutation({
    mutationFn: async () => {
      const pl = q.data!.playlists.find((p) => p.id === playlist)!;
      const items = [...pl.items, { dashboardId: null, page, durationSec: seconds }];
      await call("PUT", `/api/orgs/${org}/playlists/${pl.id}/items`, {
        items: items.map((i) => (i.page ? { page: i.page, duration_sec: i.durationSec } : { dashboard_id: i.dashboardId, duration_sec: i.durationSec })),
      });
      return pl.name;
    },
    onSuccess: (name) => setNote(t("safety.share.added", { playlist: name })),
    onError: (e) => setNote((e as Error).message),
  });
  return (
    <Bar onClose={onClose}>
      <p className="pr-6 text-muted-foreground">{t("safety.share.kioskHint")}</p>
      {q.isError && <p className="text-muted-foreground">{t("safety.share.kioskNoAccess")}</p>}
      {q.data && (
        <div className="flex flex-wrap items-center gap-2">
          <select className="rounded-md border bg-background px-2.5 py-1.5" value={playlist} onChange={(e) => setPlaylist(e.target.value)}>
            <option value="">{t("safety.share.pickPlaylist")}</option>
            {q.data.playlists.map((p) => (
              <option key={p.id} value={p.id} disabled={p.items.some((i) => i.page === page)}>
                {p.name}
              </option>
            ))}
          </select>
          <input type="number" min={5} max={3600} className="w-20 rounded-md border bg-background px-2.5 py-1.5" value={seconds} onChange={(e) => setSeconds(Number(e.target.value) || 30)} aria-label={t("kiosk.seconds")} />
          <span className="text-muted-foreground">s</span>
          <Button size="sm" disabled={!playlist || add.isPending} onClick={() => add.mutate()}>
            {t("safety.share.addToPlaylist")}
          </Button>
          <Link to="/$org/kiosk" params={{ org }} className="text-primary hover:underline">
            {t("apps.kiosk")} →
          </Link>
        </div>
      )}
      {note && <p>{note}</p>}
    </Bar>
  );
}
