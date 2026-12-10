import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Copy, ExternalLink, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { QrCode } from "@/components/QrCode";
import { API_URL, apiFetch } from "@/lib/api";
import { withTeam } from "@/lib/team-search";
import { useNow } from "@/features/can2/use-now";
import type { Stream } from "@/lib/tvs";
import { fmtDateTime, t } from "@/i18n";

// Share a camera live (DECISIONS.md D66): a link (and its QR) anyone can open without an account --
// that one camera, view only, until it expires or is revoked. The token is shown once, when created.
type Share = { id: string; label: string | null; createdAt: string; expiresAt: string | null; revokedAt: string | null; lastUsedAt: string | null };
const DURATIONS = [1, 8, 24, 168, 720, 0] as const; // hours; 0 = until revoked

async function call<T>(org: string, team: string | undefined, method: string, path: string, body?: unknown): Promise<T> {
  const res = await apiFetch(withTeam(`${API_URL}/api/orgs/${org}/tvs${path}`, team), { method, headers: body ? { "Content-Type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined });
  const data = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!res.ok) throw new Error(data?.error ?? `${res.status}`);
  return data as T;
}

export function ShareStream({ org, team, camera, onClose }: { org: string; team?: string; camera: Stream; onClose: () => void }) {
  const qc = useQueryClient();
  const key = ["cameras", org, "shares", camera.id];
  const list = useQuery({ queryKey: key, queryFn: () => call<{ shares: Share[] }>(org, team, "GET", `/${camera.id}/shares`) });
  const [label, setLabel] = useState("");
  const [hours, setHours] = useState<number>(24);
  const [fresh, setFresh] = useState<{ url: string; label: string | null } | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const create = useMutation({
    mutationFn: () => call<Share & { token: string; url?: string }>(org, team, "POST", `/${camera.id}/shares`, { label: label || undefined, ...(hours ? { hours } : {}) }),
    onMutate: () => setError(null),
    onSuccess: (s) => {
      // The server builds it (the platform's public address; locally the network address, D66).
      setFresh({ url: s.url ?? `${window.location.origin}/v/${s.token}`, label: s.label });
      setCopied(false);
      setLabel("");
      void qc.invalidateQueries({ queryKey: key });
    },
    onError: (e) => setError((e as Error).message),
  });
  const revoke = useMutation({
    mutationFn: (id: string) => call(org, team, "DELETE", `/${camera.id}/shares/${id}`),
    onSuccess: () => void qc.invalidateQueries({ queryKey: key }),
    onError: (e) => setError((e as Error).message),
  });
  const now = useNow(30_000);
  const local = ["localhost", "127.0.0.1"].includes(window.location.hostname);
  const input = "w-full rounded border bg-background px-2 py-1.5 text-sm";
  return (
    <aside className="w-80 shrink-0 overflow-y-auto rounded-lg border bg-card p-3 text-sm">
      <div className="mb-2 flex items-center justify-between">
        <h2 className="font-semibold">{t("tvs.share.title", { name: camera.name })}</h2>
        <button type="button" onClick={onClose} aria-label={t("common.close")} className="rounded p-1 hover:bg-muted">
          <X className="size-4" />
        </button>
      </div>
      <p className="mb-3 text-xs text-muted-foreground">{t("tvs.share.help")}</p>
      {local && fresh && new URL(fresh.url).hostname === window.location.hostname && <p className="mb-3 rounded bg-amber-500/10 p-2 text-xs text-amber-800 dark:text-amber-300">{t("tvs.share.localWarning")}</p>}
      <form
        className="mb-3 flex flex-col gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          create.mutate();
        }}
      >
        <input value={label} onChange={(e) => setLabel(e.target.value)} maxLength={80} placeholder={t("tvs.share.labelPlaceholder")} className={input} />
        <select value={hours} onChange={(e) => setHours(Number(e.target.value))} className={input} aria-label={t("tvs.share.duration")}>
          {DURATIONS.map((h) => (
            <option key={h} value={h}>
              {t(`tvs.share.h${h}`)}
            </option>
          ))}
        </select>
        <Button type="submit" size="sm" disabled={create.isPending}>{t("tvs.share.create")}</Button>
      </form>
      {error && <p className="mb-2 text-xs text-destructive">{error}</p>}
      {fresh && (
        <div className="mb-4 space-y-2 rounded-lg border border-primary/30 bg-primary/5 p-3">
          <QrCode value={fresh.url} className="mx-auto w-48 rounded bg-white p-2" title={t("tvs.share.qr")} />
          <code className="block break-all rounded bg-background p-1.5 text-xs">{fresh.url}</code>
          <div className="flex gap-2">
            <Button size="sm" variant="outline" onClick={() => void navigator.clipboard?.writeText(fresh.url).then(() => setCopied(true), () => undefined)}>
              <Copy className="size-3.5" /> {copied ? t("tvs.share.copied") : t("tvs.share.copy")}
            </Button>
            <a href={fresh.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 rounded-md border px-3 py-1 text-sm hover:bg-muted">
              <ExternalLink className="size-3.5" /> {t("tvs.share.open")}
            </a>
          </div>
          <p className="text-xs text-muted-foreground">{t("tvs.share.onceNote")}</p>
        </div>
      )}
      <h3 className="mb-1 text-xs font-semibold uppercase text-muted-foreground">{t("tvs.share.links")}</h3>
      <ul className="divide-y">
        {(list.data?.shares ?? []).map((s) => {
          const expired = !!s.expiresAt && Date.parse(s.expiresAt) < now;
          const state = s.revokedAt ? t("tvs.share.revoked") : expired ? t("tvs.share.expired") : s.expiresAt ? t("tvs.share.until", { at: fmtDateTime(s.expiresAt) }) : t("tvs.share.noExpiry");
          return (
            <li key={s.id} className="flex items-center justify-between gap-2 py-1.5">
              <span className="min-w-0">
                <span className="block truncate">{s.label || t("tvs.share.unnamed")}</span>
                <span className="block truncate text-xs text-muted-foreground">
                  {state}
                  {s.lastUsedAt ? ` · ${t("tvs.share.lastUsed", { at: fmtDateTime(s.lastUsedAt) })}` : ""}
                </span>
              </span>
              {!s.revokedAt && !expired && (
                <Button size="xs" variant="ghost" disabled={revoke.isPending} onClick={() => confirm(t("tvs.share.revokeConfirm")) && revoke.mutate(s.id)}>
                  {t("tvs.share.revoke")}
                </Button>
              )}
            </li>
          );
        })}
        {list.data && !list.data.shares.length && <li className="py-1.5 text-xs text-muted-foreground">{t("tvs.share.none")}</li>}
      </ul>
    </aside>
  );
}
