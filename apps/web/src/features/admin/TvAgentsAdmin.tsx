import { useState } from "react";
import { queryOptions, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Activity, ArrowUpCircle, Copy, KeyRound, Pencil, Plus, RefreshCw, RotateCcw, ScrollText, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { AccordionItem } from "@/components/ui/accordion";
import { API_URL, apiFetch } from "@/lib/api";
import { fmtDateTime, t } from "@/i18n";

// ZCTV agents = video gateways (DECISIONS.md D32, revised; D74: zctv-agent on NATS -- commands, public hosts; apps/api/src/routes/media.ts; apps/docs/src/content/docs/engineering/media-gateways.md):
// MediaMTX + zctv-agent pairs that carry the RTSP cameras. Org admins manage their org's own and see the
// shared ones; the platform console manages the shared ones. A gateway's token is shown once: it goes
// into the agent's ZCTV_TOKEN wherever the gateway runs (compose, a campus host, Kubernetes).
type TvAgent = {
  id: string;
  org: string | null;
  shared: boolean;
  name: string;
  site: string | null;
  webrtcUrl: string;
  hlsUrl: string | null;
  rtmpUrl: string | null;
  srtUrl: string | null; // D78
  weight: number;
  iceServers: unknown[] | null;
  enabled: boolean;
  hasToken: boolean;
  online: boolean;
  // the agent's NATS heartbeat (D74): null = never on NATS (older agent, or NATS blocked: HTTPS only, no commands)
  agentState: "online" | "offline" | null;
  publicHosts: string[];
  // D77: MediaMTX settings set here (null when read-only), the agent's platform, MediaMTX log readable
  mediamtx: Record<string, unknown> | null;
  platform: string | null;
  mediamtxLog: boolean;
  lastSeenAt: string | null;
  agentVersion: string | null;
  mediamtxVersion: string | null;
  status: { paths?: { name: string; ready: boolean; readers: number }[]; error?: string | null } | null;
  cameras: number;
  editable: boolean;
};

export const tvAgentsQuery = (base: string) =>
  queryOptions({
    queryKey: ["media-gateways", base],
    queryFn: async () => {
      const res = await apiFetch(`${API_URL}${base}`);
      if (!res.ok) throw new Error(`${res.status}`);
      return (await res.json()) as { agents: TvAgent[]; latestAgentVersion: string | null };
    },
    refetchInterval: 15_000,
  });

// x.y.z newer than y?
const newer = (a: string, b: string) => {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) > (pb[i] ?? 0);
  return false;
};

// The agent's recent log lines, or MediaMTX's (D77) -- fetched over NATS on demand, credentials masked by the agent.
function LogsPanel({ base, g, onClose }: { base: string; g: TvAgent; onClose: () => void }) {
  const [source, setSource] = useState<"agent" | "mediamtx">(g.mediamtxLog ? "mediamtx" : "agent");
  const [filter, setFilter] = useState("");
  const q = useQuery({
    queryKey: ["zctv-logs", g.id, source, filter],
    queryFn: () => call<{ data?: string[] }>("POST", `${base}/${g.id}/command`, { command: "logs", source, lines: 300, ...(filter ? { filter } : {}) }),
    retry: false,
  });
  return (
    <div className="mt-3 space-y-2 rounded-lg border bg-muted/30 p-3">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <select className="rounded-md border bg-background px-2 py-1" value={source} onChange={(e) => setSource(e.target.value as "agent" | "mediamtx")}>
          <option value="mediamtx" disabled={!g.mediamtxLog}>
            MediaMTX{g.mediamtxLog ? "" : ` (${t("tvAgents.logsMtxOff")})`}
          </option>
          <option value="agent">zctv-agent</option>
        </select>
        <input className="w-48 rounded-md border bg-background px-2 py-1" placeholder={t("tvAgents.logsFilter")} value={filter} onChange={(e) => setFilter(e.target.value)} />
        <Button size="xs" variant="outline" onClick={() => void q.refetch()} disabled={q.isFetching}>
          <RefreshCw /> {t("tvAgents.logsRefresh")}
        </Button>
        <span className="flex-1" />
        <button type="button" className="text-muted-foreground hover:text-foreground" onClick={onClose} aria-label={t("common.close")}>
          ×
        </button>
      </div>
      {q.isError && <p className="text-sm text-destructive">{(q.error as Error).message}</p>}
      <pre className="max-h-96 overflow-auto rounded-md bg-black/90 p-2 font-mono text-[11px] leading-snug text-green-100">
        {q.isFetching && !q.data ? "…" : (q.data?.data ?? []).join("\n") || t("tvAgents.logsEmpty")}
      </pre>
    </div>
  );
}

type AgentStatus = { version?: string; uptimeS?: number; paths?: { ready: boolean; readers: number }[]; publicHosts?: string[]; error?: string | null };
function agentStatusText(name: string, r: { data?: AgentStatus }) {
  const d = r.data ?? {};
  const paths = d.paths ?? [];
  return t("tvAgents.statusText", {
    name,
    version: d.version ?? "?",
    uptime: Math.round((d.uptimeS ?? 0) / 60),
    live: paths.filter((p) => p.ready).length,
    total: paths.length,
    viewers: paths.reduce((n, p) => n + p.readers, 0),
  }) + (d.error ? ` -- ${d.error}` : "");
}

async function call<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await apiFetch(`${API_URL}${url}`, { method, headers: body ? { "content-type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined });
  if (!res.ok) throw new Error(((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? `${res.status}`);
  return res.json() as Promise<T>;
}

const input = "w-full rounded-md border bg-background px-2.5 py-1.5 text-sm";

export function TvAgentsTab({ base, platform = false }: { base: string; platform?: boolean }) {
  const qc = useQueryClient();
  const q = useQuery(tvAgentsQuery(base));
  const [editing, setEditing] = useState<TvAgent | "new" | null>(null);
  const [token, setToken] = useState<{ name: string; token: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const run = useMutation({
    mutationFn: (fn: () => Promise<unknown>) => fn(),
    onMutate: () => setError(null),
    onError: (e) => setError(e instanceof Error ? e.message : String(e)),
    onSettled: () => qc.invalidateQueries({ queryKey: ["media-gateways", base] }),
  });
  const list = q.data?.agents ?? [];
  const latest = q.data?.latestAgentVersion ?? null;
  const [logsOf, setLogsOf] = useState<string | null>(null);

  return (
    <div className="grid gap-4">
      <div className="flex flex-wrap items-start gap-3">
        <p className="min-w-0 flex-1 text-sm text-muted-foreground">{platform ? t("tvAgents.leadPlatform") : t("tvAgents.lead")}</p>
        <Button size="sm" onClick={() => setEditing("new")}>
          <Plus /> {t("tvAgents.add")}
        </Button>
      </div>
      {error && <p className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm">{error}</p>}
      {note && (
        <p className="flex items-start gap-2 rounded-lg border bg-muted/40 px-3 py-2 text-sm">
          <span className="flex-1">{note}</span>
          <button type="button" className="text-muted-foreground hover:text-foreground" onClick={() => setNote(null)} aria-label={t("common.close")}>
            ×
          </button>
        </p>
      )}
      {token && <TokenPanel name={token.name} token={token.token} onClose={() => setToken(null)} />}
      {editing && (
        <GatewayForm
          gw={editing === "new" ? null : editing}
          busy={run.isPending}
          onCancel={() => setEditing(null)}
          onSave={(body) =>
            run.mutate(async () => {
              if (editing === "new") {
                const r = await call<{ gateway: TvAgent; token: string }>("POST", base, body);
                setToken({ name: r.gateway.name, token: r.token });
              } else await call("PATCH", `${base}/${editing.id}`, body);
              setEditing(null);
            })
          }
        />
      )}
      {q.isPending && <p className="text-sm text-muted-foreground">…</p>}
      {q.isSuccess && list.length === 0 && !editing && <p className="rounded-xl border border-dashed p-6 text-center text-sm text-muted-foreground">{t("tvAgents.empty")}</p>}
      <ul className="grid gap-2">
        {list.map((g) => (
          <li key={g.id}>
            {/* one accordion item per agent (closed: state, name, site, online/last seen) */}
            <AccordionItem
              variant="inner"
              remember={`zctv:${g.id}`}
              title={
                <span className="flex items-center gap-2">
                  <span className={`size-2.5 shrink-0 rounded-full ${!g.enabled ? "bg-muted-foreground/40" : g.online ? "bg-emerald-500" : "bg-red-500"}`} aria-hidden />
                  {g.name}
                  {g.site && <span className="font-normal text-muted-foreground">· {g.site}</span>}
                </span>
              }
              badge={
                g.shared ? (
                  <span className="rounded-full bg-accent px-2 text-xs font-normal text-accent-foreground">{t("tvAgents.shared")}</span>
                ) : (
                  platform && g.org && <span className="rounded-full bg-muted px-2 text-xs font-normal">{g.org}</span>
                )
              }
              meta={`${!g.enabled ? t("tvAgents.disabled") : g.online ? t("tvAgents.online") : g.lastSeenAt ? t("tvAgents.lastSeen", { at: fmtDateTime(g.lastSeenAt) }) : t("tvAgents.neverSeen")} · ${t("tvAgents.cameras", { n: g.cameras })}`}
            >
            <div className="grid gap-1 text-xs text-muted-foreground sm:grid-cols-2">
              <span className="truncate">WHEP: {g.webrtcUrl}</span>
              <span className="truncate">HLS: {g.hlsUrl ?? "—"}</span>
              {g.rtmpUrl && <span className="truncate">RTMP ({t("tvAgents.rtmpShort")}): {g.rtmpUrl}</span>}
              {g.srtUrl && <span className="truncate">SRT: {g.srtUrl}</span>}
              <span>{t("tvAgents.cameras", { n: g.cameras })}{g.weight > 1 ? ` · ${t("tvAgents.weightShort", { n: g.weight })}` : ""}{g.status?.paths ? ` · ${t("tvAgents.live", { n: g.status.paths.filter((p) => p.ready).length, viewers: g.status.paths.reduce((n, p) => n + p.readers, 0) })}` : ""}</span>
              <span>{[g.agentVersion && `zctv-agent ${g.agentVersion}`, g.mediamtxVersion && `MediaMTX ${g.mediamtxVersion}`].filter(Boolean).join(" · ")}</span>
              <span className="truncate">{t("tvAgents.publicHostsShort")}: {g.publicHosts.length ? g.publicHosts.join(", ") : t("tvAgents.publicHostsMachine")}</span>
              <span>{g.agentState === "online" ? t("tvAgents.natsOn") : g.agentState === "offline" ? t("tvAgents.natsOff") : t("tvAgents.natsNever")}</span>
            </div>
            {g.status?.error && <p className="mt-2 rounded-md bg-destructive/10 px-2 py-1 text-xs">{g.status.error}</p>}
            {g.editable && (
              <div className="mt-3 flex flex-wrap gap-2">
                <label className="mr-2 flex items-center gap-1.5 text-sm">
                  <input type="checkbox" checked={g.enabled} onChange={() => run.mutate(() => call("PATCH", `${base}/${g.id}`, { enabled: !g.enabled }))} /> {t("tvAgents.enabled")}
                </label>
                <Button size="sm" variant="outline" onClick={() => setEditing(g)}>
                  <Pencil /> {t("common.edit")}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    window.confirm(t("tvAgents.rotateConfirm", { name: g.name })) &&
                    run.mutate(async () => setToken({ name: g.name, token: (await call<{ token: string }>("POST", `${base}/${g.id}/token`, {})).token }))
                  }
                >
                  <KeyRound /> {t("tvAgents.newToken")}
                </Button>
                {g.agentState === "online" && (
                  <>
                    <Button size="sm" variant="outline" onClick={() => run.mutate(async () => setNote(agentStatusText(g.name, await call<{ data?: AgentStatus }>("POST", `${base}/${g.id}/command`, { command: "status" }))))}>
                      <Activity /> {t("tvAgents.cmdStatus")}
                    </Button>
                    <Button size="sm" variant="outline" onClick={() => run.mutate(async () => (await call("POST", `${base}/${g.id}/command`, { command: "resync" }), setNote(t("tvAgents.resynced", { name: g.name }))))}>
                      <RefreshCw /> {t("tvAgents.cmdResync")}
                    </Button>
                    <Button size="sm" variant="outline" onClick={() => setLogsOf(logsOf === g.id ? null : g.id)}>
                      <ScrollText /> {t("tvAgents.cmdLogs")}
                    </Button>
                    {latest && g.agentVersion && newer(latest, g.agentVersion) && (
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() =>
                          window.confirm(t("tvAgents.updateConfirm", { name: g.name, from: g.agentVersion ?? "?", to: latest })) &&
                          run.mutate(async () => (await call("POST", `${base}/${g.id}/command`, { command: "update" }), setNote(t("tvAgents.updating", { name: g.name, to: latest }))))
                        }
                      >
                        <ArrowUpCircle /> {t("tvAgents.cmdUpdate", { to: latest })}
                      </Button>
                    )}
                    <Button size="sm" variant="outline" onClick={() => window.confirm(t("tvAgents.restartConfirm", { name: g.name })) && run.mutate(async () => (await call("POST", `${base}/${g.id}/command`, { command: "restart" }), setNote(t("tvAgents.restarted", { name: g.name }))))}>
                      <RotateCcw /> {t("tvAgents.cmdRestart")}
                    </Button>
                  </>
                )}
                <Button size="sm" variant="ghost" className="text-destructive" onClick={() => window.confirm(t("tvAgents.deleteConfirm", { name: g.name, n: g.cameras })) && run.mutate(() => call("DELETE", `${base}/${g.id}`))}>
                  <Trash2 /> {t("common.delete")}
                </Button>
              </div>
            )}
            {logsOf === g.id && <LogsPanel base={base} g={g} onClose={() => setLogsOf(null)} />}
            </AccordionItem>
          </li>
        ))}
      </ul>
    </div>
  );
}

function GatewayForm({ gw, busy, onCancel, onSave }: { gw: TvAgent | null; busy: boolean; onCancel: () => void; onSave: (b: Record<string, unknown>) => void }) {
  const [name, setName] = useState(gw?.name ?? "");
  const [site, setSite] = useState(gw?.site ?? "");
  const [webrtcUrl, setWebrtc] = useState(gw?.webrtcUrl ?? "");
  const [hlsUrl, setHls] = useState(gw?.hlsUrl ?? "");
  const [rtmpUrl, setRtmp] = useState(gw?.rtmpUrl ?? "");
  const [srtUrl, setSrt] = useState(gw?.srtUrl ?? "");
  const [weight, setWeight] = useState(String(gw?.weight ?? 1));
  const [ice, setIce] = useState(gw?.iceServers ? JSON.stringify(gw.iceServers) : "");
  const [hosts, setHosts] = useState((gw?.publicHosts ?? []).join(", "));
  const [mtx, setMtx] = useState(gw?.mediamtx && Object.keys(gw.mediamtx).length ? JSON.stringify(gw.mediamtx, null, 2) : "");
  const [bad, setBad] = useState<string | null>(null);
  return (
    <form
      className="grid gap-3 rounded-xl border bg-muted/30 p-4 sm:grid-cols-2"
      onSubmit={(e) => {
        e.preventDefault();
        let iceServers: unknown = null;
        if (ice.trim()) {
          try {
            iceServers = JSON.parse(ice);
            if (!Array.isArray(iceServers)) throw new Error();
          } catch {
            setBad(t("tvAgents.iceBad"));
            return;
          }
        }
        let mediamtx: Record<string, unknown> | null = null;
        if (mtx.trim()) {
          try {
            mediamtx = JSON.parse(mtx);
            if (!mediamtx || typeof mediamtx !== "object" || Array.isArray(mediamtx)) throw new Error();
          } catch {
            setBad(t("tvAgents.mediamtxBad"));
            return;
          }
        }
        onSave({ name, site: site || null, webrtcUrl, hlsUrl: hlsUrl || null, rtmpUrl: rtmpUrl || null, srtUrl: srtUrl || null, weight: Math.min(100, Math.max(1, Math.round(Number(weight) || 1))), iceServers, publicHosts: hosts.split(/[\s,]+/).filter(Boolean), mediamtx });
      }}
    >
      <label className="grid gap-1 text-sm">
        <span className="text-xs text-muted-foreground">{t("tvAgents.name")}</span>
        <input className={input} required maxLength={80} value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      <label className="grid gap-1 text-sm">
        <span className="text-xs text-muted-foreground">{t("tvAgents.site")}</span>
        <input className={input} maxLength={120} value={site} onChange={(e) => setSite(e.target.value)} placeholder={t("tvAgents.sitePh")} />
      </label>
      <label className="grid gap-1 text-sm">
        <span className="text-xs text-muted-foreground">{t("tvAgents.webrtcUrl")}</span>
        <input className={input} required type="url" value={webrtcUrl} onChange={(e) => setWebrtc(e.target.value)} placeholder="https://rtc-campus.zc8.example.com" />
      </label>
      <label className="grid gap-1 text-sm">
        <span className="text-xs text-muted-foreground">{t("tvAgents.hlsUrl")}</span>
        <input className={input} type="url" value={hlsUrl} onChange={(e) => setHls(e.target.value)} placeholder="https://hls-campus.zc8.example.com" />
      </label>
      <label className="grid gap-1 text-sm sm:col-span-2">
        <span className="text-xs text-muted-foreground">{t("tvAgents.rtmpUrl")}</span>
        <input className={input} value={rtmpUrl} onChange={(e) => setRtmp(e.target.value)} pattern="^rtmps?://[^\s/]+/?$" placeholder="rtmp://10.0.0.5:1935" />
        <span className="text-xs text-muted-foreground">{t("tvAgents.rtmpHint")}</span>
      </label>
      <label className="grid gap-1 text-sm sm:col-span-2">
        <span className="text-xs text-muted-foreground">{t("tvAgents.srtUrl")}</span>
        <input className={input} value={srtUrl} onChange={(e) => setSrt(e.target.value)} pattern="^srt://[^\s/?]+$" placeholder="srt://203.0.113.10:8890" />
        <span className="text-xs text-muted-foreground">{t("tvAgents.srtHint")}</span>
      </label>
      <label className="grid gap-1 text-sm sm:col-span-2">
        <span className="text-xs text-muted-foreground">{t("tvAgents.publicHosts")}</span>
        <input className={input} maxLength={600} value={hosts} onChange={(e) => setHosts(e.target.value)} placeholder="10.2.2.107, cameras.example.edu" />
        <span className="text-xs text-muted-foreground">{t("tvAgents.publicHostsHint")}</span>
      </label>
      <label className="grid gap-1 text-sm sm:col-span-2">
        <span className="text-xs text-muted-foreground">{t("tvAgents.mediamtx")}</span>
        <textarea className={`${input} font-mono text-xs`} rows={4} value={mtx} onChange={(e) => setMtx(e.target.value)} placeholder={'{ "logLevel": "debug", "readTimeout": "20s" }'} />
        <span className="text-xs text-muted-foreground">{t("tvAgents.mediamtxHint")}</span>
      </label>
      <label className="grid gap-1 text-sm sm:col-span-2">
        <span className="text-xs text-muted-foreground">{t("tvAgents.weight")}</span>
        <input className={`${input} w-28`} type="number" min={1} max={100} step={1} value={weight} onChange={(e) => setWeight(e.target.value)} />
        <span className="text-xs text-muted-foreground">{t("tvAgents.weightHint")}</span>
      </label>
      <label className="grid gap-1 text-sm sm:col-span-2">
        <span className="text-xs text-muted-foreground">{t("tvAgents.ice")}</span>
        <input className={`${input} font-mono`} value={ice} onChange={(e) => setIce(e.target.value)} placeholder='[{"urls":"turn:turn.zc8.example.com:3478","username":"…","credential":"…"}]' />
        <span className="text-xs text-muted-foreground">{t("tvAgents.iceHint")}</span>
      </label>
      {bad && <p className="text-sm text-destructive sm:col-span-2">{bad}</p>}
      <p className="text-xs text-muted-foreground sm:col-span-2">{t("tvAgents.urlHint")}</p>
      <div className="flex justify-end gap-2 sm:col-span-2">
        <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
          {t("common.cancel")}
        </Button>
        <Button type="submit" size="sm" disabled={busy}>
          {gw ? t("common.save") : t("tvAgents.create")}
        </Button>
      </div>
    </form>
  );
}

// The token, once, with how to start the gateway in each place it can run.
function TokenPanel({ name, token, onClose }: { name: string; token: string; onClose: () => void }) {
  const [where, setWhere] = useState<"compose" | "host" | "k8s">("host");
  const [copied, setCopied] = useState(false);
  const snippet = {
    compose: `# deploy/node (infra/docker in development), in .env:\nZCTV_TOKEN=${token}\nMEDIA_PUBLIC_HOSTS=<this machine's LAN or public IP>\n\ndocker compose --profile media up -d`,
    host: `# next to gateway-compose.yaml + mediamtx.yml (both in /docs/files/media/), in .env:\nZC8_API_URL=${window.location.origin.replace(":3000", ":3333")}\nZCTV_TOKEN=${token}\nMEDIA_PUBLIC_HOSTS=<this host's public IP or DNS name>\n\ndocker compose -f gateway-compose.yaml up -d`,
    k8s: `kubectl -n zc8 create secret generic media-<gateway>-token \\\n  --from-literal=token='${token}'\n# deploy/helm/zc8 values, then helm upgrade:\nmedia:\n  gateways:\n    - name: <gateway>\n      publicHosts: "<the LoadBalancer IP browsers reach>"`,
  }[where];
  return (
    <section className="grid gap-3 rounded-xl border border-primary/40 bg-primary/5 p-4">
      <div className="flex items-center gap-2">
        <KeyRound className="size-4" />
        <h3 className="font-semibold">{t("tvAgents.tokenTitle", { name })}</h3>
        <span className="flex-1" />
        <Button size="sm" variant="ghost" onClick={onClose}>
          {t("tvAgents.tokenDone")}
        </Button>
      </div>
      <p className="text-sm text-muted-foreground">{t("tvAgents.tokenOnce")}</p>
      <div className="flex items-center gap-2">
        <code className="min-w-0 flex-1 truncate rounded-md border bg-background px-2 py-1.5 font-mono text-xs">{token}</code>
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            void navigator.clipboard.writeText(token).then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            });
          }}
        >
          <Copy /> {copied ? t("tvAgents.copied") : t("tvAgents.copy")}
        </Button>
      </div>
      <div className="flex gap-1 text-sm" role="tablist">
        {(["host", "compose", "k8s"] as const).map((k) => (
          <button key={k} type="button" role="tab" aria-selected={where === k} onClick={() => setWhere(k)} className="rounded-md px-2.5 py-1 text-muted-foreground aria-selected:bg-accent aria-selected:text-accent-foreground">
            {t(`tvAgents.where.${k}`)}
          </button>
        ))}
      </div>
      <pre className="overflow-x-auto rounded-md border bg-background p-3 font-mono text-xs leading-5">{snippet}</pre>
    </section>
  );
}
