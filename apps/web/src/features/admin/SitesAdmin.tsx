import { useState } from "react";
import { queryOptions, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Copy, KeyRound, Plus, RefreshCw, Trash2, Upload } from "lucide-react";
import { Button } from "@/components/ui/button";
import { AccordionItem } from "@/components/ui/accordion";
import { API_URL, apiFetch } from "@/lib/api";
import { fmtDateTime, t, type MessageKey } from "@/i18n";

// Sites (D84; apps/api/src/routes/sites.ts, src/sites/agent.ts; docs engineering/sites): zc8 installs managed
// from here, each run by its zc-agent. The platform console sees every site and the releases; an org on a plan
// with `sites` (Enterprise) manages its own in Administration › Sites. Updates are approve-first and applied
// in the site's maintenance window; the agent verifies every release's signature itself.

const input = "rounded border bg-background px-2 py-1.5 text-sm";

type Status = {
  protocol?: number;
  capabilities?: string[];
  platform?: string;
  uptimeS?: number;
  components?: { name: string; service?: string; image?: string; state?: string; health?: string }[];
  host?: { cpuPct?: number; memPct?: number; diskPct?: number; diskFreeGB?: number; load1?: number };
  backlog?: { pending?: number; oldestS?: number | null; relayed?: number; error?: string | null };
  sre?: { ok?: number; warn?: number; fail?: number; failing?: string[] };
  backups?: { lastAt?: string | null; ok?: boolean };
  update?: { id?: string; state?: string; step?: string; error?: string | null } | null;
  updateNeeded?: boolean;
};
type Window = { days: number[]; start: string; hours: number; tz: string };
type Update = { id: string; version: string; fromVersion: string | null; state: string; step: string | null; error: string | null; now: boolean; auto: boolean; approvedAt: string; finishedAt: string | null; log: { at: string; step: string; ok: boolean; detail?: string }[] };
type Site = {
  id: string;
  org: string | null;
  name: string;
  description: string | null;
  kind: "site" | "peer";
  share: { scope: "all" | "public" | "devices"; devices?: string[] };
  enabled: boolean;
  enrolled: boolean;
  enrollPending: boolean;
  enrollExpiresAt: string | null;
  state: "online" | "offline" | "never" | "disabled";
  lastSeenAt: string | null;
  version: string | null;
  latest: string | null;
  drift: boolean;
  status: Status | null;
  channel: "stable" | "beta";
  autoUpdate: boolean;
  window: Window;
  pinnedVersion: string | null;
  canary: boolean;
  apps: string[];
  configApplied: { version: string; at: string; ok: boolean; applied?: number; disabled?: number; skipped?: string[]; error?: string | null } | null;
  update?: Update | null;
};
type Release = { id: string; version: string; channel: "stable" | "beta"; withdrawn: boolean; migrations: boolean; notes: string | null; protocol: { min: number; max: number }; createdAt: string };
type Data = { sites: Site[]; releases: Release[]; orgs?: string[]; platform: boolean; protocol: { min: number; max: number } };
type Detail = { site: Site; updates: Update[]; commands: { id: string; command: string; args: Record<string, unknown>; state: string; result: { ok: boolean; error?: string; data?: unknown } | null; createdAt: string; doneAt: string | null }[]; events: { id: string; kind: string; at: string; detail: Record<string, unknown> | null }[] };

const sitesQuery = (base: string) =>
  queryOptions({
    queryKey: ["sites", base],
    queryFn: async () => {
      const res = await apiFetch(`${API_URL}${base}`);
      const j = await res.json().catch(() => null);
      if (!res.ok) throw new Error((j as { error?: string } | null)?.error ?? `${res.status}`);
      return j as Data;
    },
    refetchInterval: 30_000,
  });

async function call<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await apiFetch(`${API_URL}${path}`, { method, headers: body === undefined ? {} : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const j = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!res.ok) throw new Error(j?.error ?? `${res.status}`);
  return j as T;
}

// a label for a value the server may send that this build doesn't know yet (D84: unknown values are shown, not dropped)
function tx(key: string, fallback: string) {
  const v = t(key as MessageKey);
  return v === key ? fallback : v;
}

const DOT: Record<Site["state"], string> = { online: "bg-emerald-500", offline: "bg-red-500", never: "bg-muted-foreground/40", disabled: "bg-muted-foreground/40" };
const UPDATE_TONE: Record<string, string> = { done: "text-emerald-600", failed: "text-destructive", rolled_back: "text-amber-600", applying: "text-primary", waiting: "text-muted-foreground", approved: "text-primary", canceled: "text-muted-foreground" };

function newerReleases(rels: Release[], s: Site) {
  return rels.filter((r) => !r.withdrawn && (r.channel === "stable" || s.channel === "beta") && r.version !== s.version);
}

export function SitesTab({ base, platform = false }: { base: string; platform?: boolean }) {
  const qc = useQueryClient();
  const q = useQuery(sitesQuery(base));
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [code, setCode] = useState<{ name: string; code: string; expiresAt: string } | null>(null);
  const run = useMutation({
    mutationFn: (fn: () => Promise<unknown>) => fn(),
    onMutate: () => setError(null),
    onError: (e) => setError(e instanceof Error ? e.message : String(e)),
    onSettled: () => qc.invalidateQueries({ queryKey: ["sites", base] }),
  });
  const act = (fn: () => Promise<unknown>) => run.mutate(fn);
  const sites = q.data?.sites ?? [];
  const count = (st: Site["state"]) => sites.filter((s) => s.state === st).length;

  return (
    <div className="grid gap-3">
      <div className="flex flex-wrap items-start gap-3">
        <p className="min-w-0 flex-1 text-sm text-muted-foreground">{platform ? t("sites.leadPlatform") : t("sites.lead")}</p>
        <Button size="sm" onClick={() => setAdding(!adding)}>
          <Plus /> {t("sites.add")}
        </Button>
      </div>
      {error && <p className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm">{error}</p>}
      {q.isError && <p className="text-sm text-destructive">{q.error.message}</p>}
      {adding && (
        <NewSite
          orgs={q.data?.orgs}
          busy={run.isPending}
          onCancel={() => setAdding(false)}
          onSave={(b) =>
            act(async () => {
              const r = await call<{ code: string; expiresAt: string }>("POST", base, b);
              setCode({ name: b.name as string, ...r });
              setAdding(false);
            })
          }
        />
      )}
      {code && <EnrollPanel {...code} onClose={() => setCode(null)} />}
      {q.data && sites.length > 0 && (
        <p className="text-sm">
          {t("sites.summary", { n: sites.length, on: count("online"), off: count("offline"), never: count("never") })}
          {sites.some((s) => s.drift) && <span className="ml-2 text-amber-600">{t("sites.driftCount", { n: sites.filter((s) => s.drift).length })}</span>}
          {sites.some((s) => s.update) && <span className="ml-2 text-primary">{t("sites.updatesOpen", { n: sites.filter((s) => s.update).length })}</span>}
        </p>
      )}
      {q.isSuccess && sites.length === 0 && !adding && <p className="rounded-xl border border-dashed p-6 text-center text-sm text-muted-foreground">{t("sites.empty")}</p>}
      {sites.map((s) => (
        <AccordionItem
          key={s.id}
          variant="inner"
          remember={`site:${s.id}`}
          title={
            <span className="flex items-center gap-2">
              <span className={`inline-block size-2 rounded-full ${DOT[s.state]}`} aria-hidden />
              {s.name}
              {s.kind === "peer" && <span className="rounded-full bg-accent px-2 text-xs text-accent-foreground">{t("sites.kind.peer")}</span>}
              {platform && s.org && <span className="text-xs text-muted-foreground">· {s.org}</span>}
            </span>
          }
          meta={[
            t(`sites.state.${s.state}`),
            s.version ? `v${s.version}` : null,
            s.drift ? t("sites.drift", { v: s.latest ?? "" }) : null,
            s.status?.backlog?.pending ? t("sites.backlogShort", { n: s.status.backlog.pending }) : null,
            s.update ? t("sites.updateShort", { v: s.update.version, state: tx(`sites.us.${s.update.state}`, s.update.state) }) : null,
          ]
            .filter(Boolean)
            .join(" · ")}
        >
          <SiteDetail base={base} id={s.id} releases={q.data!.releases} platform={platform} onEnrollCode={(c) => setCode({ name: s.name, ...c })} />
        </AccordionItem>
      ))}
      {platform && <ReleasesPanel />}
    </div>
  );
}

function NewSite({ orgs, busy, onCancel, onSave }: { orgs?: string[]; busy: boolean; onCancel: () => void; onSave: (b: Record<string, unknown>) => void }) {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [org, setOrg] = useState("");
  const [kind, setKind] = useState<"site" | "peer">("site");
  return (
    <form
      className="grid gap-2 rounded-lg border p-3"
      onSubmit={(e) => {
        e.preventDefault();
        onSave({ name, kind, ...(description ? { description } : {}), ...(orgs ? { org } : {}) });
      }}
    >
      <div className="grid gap-2 sm:grid-cols-3">
        <input required className={input} placeholder={t("sites.name")} aria-label={t("sites.name")} value={name} onChange={(e) => setName(e.target.value)} />
        <input className={`${input} ${orgs ? "" : "sm:col-span-2"}`} placeholder={t("sites.description")} aria-label={t("sites.description")} value={description} onChange={(e) => setDescription(e.target.value)} />
        {orgs && (
          <select required className={input} aria-label={t("sites.org")} value={org} onChange={(e) => setOrg(e.target.value)}>
            <option value="">{t("sites.org")}</option>
            {orgs.map((o) => (
              <option key={o} value={o}>
                {o}
              </option>
            ))}
          </select>
        )}
      </div>
      <div className="flex flex-wrap gap-4 text-sm">
        {(["site", "peer"] as const).map((k) => (
          <label key={k} className="flex items-center gap-1">
            <input type="radio" name="kind" checked={kind === k} onChange={() => setKind(k)} /> {t(`sites.kind.${k}`)}
          </label>
        ))}
      </div>
      <p className="text-xs text-muted-foreground">{kind === "peer" ? t("sites.newPeerHelp") : t("sites.newHelp")}</p>
      <div className="flex gap-2">
        <Button size="sm" type="submit" disabled={busy}>
          {t("common.save")}
        </Button>
        <Button size="sm" type="button" variant="ghost" onClick={onCancel}>
          {t("common.cancel")}
        </Button>
      </div>
    </form>
  );
}

function EnrollPanel({ name, code, expiresAt, onClose }: { name: string; code: string; expiresAt: string; onClose: () => void }) {
  const [copied, setCopied] = useState(false);
  const snippet = `# deploy/node, in .env (then: docker compose --profile site up -d zc-agent)\nZC_API_URL=${window.location.origin}\nZC_ENROLL_CODE=${code}\nZC_RELEASE_KEYS=<the platform's release public key(s)>`;
  return (
    <section className="grid gap-3 rounded-xl border border-primary/40 bg-primary/5 p-4">
      <div className="flex items-center gap-2">
        <KeyRound className="size-4" />
        <h3 className="font-semibold">{t("sites.codeTitle", { name })}</h3>
        <span className="flex-1" />
        <Button size="sm" variant="ghost" onClick={onClose}>
          {t("sites.codeDone")}
        </Button>
      </div>
      <p className="text-sm text-muted-foreground">{t("sites.codeOnce", { at: fmtDateTime(expiresAt) })}</p>
      <div className="flex items-center gap-2">
        <code className="min-w-0 flex-1 truncate rounded-md border bg-background px-2 py-1.5 font-mono text-sm">{code}</code>
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            void navigator.clipboard.writeText(code).then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            });
          }}
        >
          <Copy /> {copied ? t("tvAgents.copied") : t("tvAgents.copy")}
        </Button>
      </div>
      <pre className="overflow-x-auto rounded-md border bg-background p-2 text-xs">{snippet}</pre>
    </section>
  );
}

function Stat({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="rounded-lg border px-2 py-1.5">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="text-sm">{children}</div>
    </div>
  );
}

const pct = (v?: number) => (v === undefined ? "—" : `${v.toFixed(0)}%`);
function dur(s?: number | null) {
  if (s === undefined || s === null) return "—";
  if (s < 120) return `${Math.round(s)} s`;
  if (s < 7200) return `${Math.round(s / 60)} min`;
  if (s < 172800) return `${Math.round(s / 3600)} h`;
  return `${Math.round(s / 86400)} d`;
}

function SiteDetail({ base, id, releases, platform, onEnrollCode }: { base: string; id: string; releases: Release[]; platform: boolean; onEnrollCode: (c: { code: string; expiresAt: string }) => void }) {
  const qc = useQueryClient();
  const path = `${base}/${id}`;
  const q = useQuery({
    queryKey: ["site", path],
    queryFn: async () => {
      const res = await apiFetch(`${API_URL}${path}`);
      if (!res.ok) throw new Error(`${res.status}`);
      return (await res.json()) as Detail;
    },
    refetchInterval: 10_000,
  });
  const [error, setError] = useState<string | null>(null);
  const run = useMutation({
    mutationFn: (fn: () => Promise<unknown>) => fn(),
    onMutate: () => setError(null),
    onError: (e) => setError(e instanceof Error ? e.message : String(e)),
    onSettled: () => (qc.invalidateQueries({ queryKey: ["site", path] }), qc.invalidateQueries({ queryKey: ["sites", base] })),
  });
  const act = (fn: () => Promise<unknown>) => run.mutate(fn);
  if (q.isPending) return <p className="text-sm text-muted-foreground">{t("common.loading")}</p>;
  if (q.isError) return <p className="text-sm text-destructive">{q.error.message}</p>;
  const { site: s, updates, commands, events } = q.data;
  const st = s.status ?? {};
  const open = updates.find((u) => ["approved", "waiting", "applying"].includes(u.state));

  return (
    <div className="grid gap-4">
      {error && <p className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm">{error}</p>}
      {s.description && <p className="text-sm text-muted-foreground">{s.description}</p>}
      {!s.enrolled && (
        <p className="rounded-lg border border-dashed px-3 py-2 text-sm">
          {s.enrollPending ? t("sites.waitingEnroll", { at: s.enrollExpiresAt ? fmtDateTime(s.enrollExpiresAt) : "" }) : t("sites.codeExpired")}
        </p>
      )}
      {st.updateNeeded && <p className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm">{t("sites.updateNeeded")}</p>}

      {s.enrolled && (
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          <Stat label={t("sites.lastSeen")}>{s.lastSeenAt ? fmtDateTime(s.lastSeenAt) : "—"}</Stat>
          <Stat label={t("sites.version")}>
            <span className="font-mono">{s.version ?? "—"}</span>
            {s.drift && <span className="ml-1 text-xs text-amber-600">→ {s.latest}</span>}
          </Stat>
          <Stat label={t("sites.host")}>
            CPU {pct(st.host?.cpuPct)} · {t("sites.mem")} {pct(st.host?.memPct)}
          </Stat>
          <Stat label={t("sites.disk")}>
            {pct(st.host?.diskPct)} {st.host?.diskFreeGB !== undefined && <span className="text-xs text-muted-foreground">({t("sites.free", { gb: st.host.diskFreeGB })})</span>}
          </Stat>
          <Stat label={t("sites.backlog")}>
            {st.backlog?.pending ?? "—"} {st.backlog?.oldestS ? <span className="text-xs text-muted-foreground">({t("sites.oldest", { d: dur(st.backlog.oldestS) })})</span> : null}
            {st.backlog?.error && <div className="text-xs text-destructive">{st.backlog.error}</div>}
          </Stat>
          <Stat label={t("sites.relayed")}>{st.backlog?.relayed ?? "—"}</Stat>
          <Stat label={t("sites.sre")}>
            <span className="text-emerald-600">{st.sre?.ok ?? 0}</span> / <span className="text-amber-600">{st.sre?.warn ?? 0}</span> / <span className="text-destructive">{st.sre?.fail ?? 0}</span>
            {!!st.sre?.failing?.length && <div className="text-xs text-destructive">{st.sre.failing.join(", ")}</div>}
          </Stat>
          <Stat label={t("sites.backup")}>{st.backups?.lastAt ? fmtDateTime(st.backups.lastAt) : t("sites.never")}</Stat>
          <Stat label={t("sites.uptime")}>{dur(st.uptimeS)}</Stat>
          <Stat label={t("sites.protocol")}>
            {st.protocol ?? "—"} <span className="text-xs text-muted-foreground">{st.platform}</span>
          </Stat>
        </div>
      )}

      {!!st.components?.length && (
        <div className="overflow-x-auto rounded border">
          <table className="w-full text-sm">
            <thead className="bg-muted/50 text-left text-xs text-muted-foreground">
              <tr>
                <th className="px-2 py-1 font-medium">{t("sites.component")}</th>
                <th className="px-2 py-1 font-medium">{t("sites.image")}</th>
                <th className="px-2 py-1 font-medium">{t("sites.cstate")}</th>
              </tr>
            </thead>
            <tbody>
              {st.components.map((c) => (
                <tr key={c.name} className="border-t">
                  <td className="px-2 py-1">{c.name}</td>
                  <td className="max-w-72 truncate px-2 py-1 font-mono text-xs">{c.image}</td>
                  <td className={`px-2 py-1 ${c.state !== "running" || c.health === "unhealthy" ? "text-destructive" : ""}`}>
                    {c.state}
                    {c.health ? ` (${c.health})` : ""}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {s.kind === "peer" ? (
        <Share path={path} s={s} busy={run.isPending} act={act} />
      ) : (
        <>
          <Updates path={path} s={s} open={open} updates={updates} releases={newerReleases(releases, s)} busy={run.isPending} act={act} />
          <Policy path={path} s={s} releases={releases} platform={platform} busy={run.isPending} act={act} />
          <Assignments path={path} s={s} busy={run.isPending} act={act} />
        </>
      )}
      {s.enrolled && <Commands path={path} s={s} commands={commands} busy={run.isPending} act={act} />}

      <details className="rounded-lg border p-2">
        <summary className="cursor-pointer text-sm font-medium">{t("sites.history", { n: events.length })}</summary>
        <ul className="mt-2 grid gap-1 text-xs">
          {events.map((e) => (
            <li key={e.id}>
              <span className="text-muted-foreground">{fmtDateTime(e.at)}</span> · {tx(`sites.ev.${e.kind}`, e.kind)}
              {e.detail && Object.keys(e.detail).length > 0 && <span className="ml-1 font-mono text-muted-foreground">{JSON.stringify(e.detail)}</span>}
            </li>
          ))}
        </ul>
      </details>

      <div className="flex flex-wrap gap-2 border-t pt-3">
        {!s.enrolled ? (
          <Button size="sm" variant="outline" disabled={run.isPending} onClick={() => act(async () => onEnrollCode(await call("POST", `${path}/enroll-code`, {})))}>
            <KeyRound /> {t("sites.newCode")}
          </Button>
        ) : (
          <Button
            size="sm"
            variant="outline"
            disabled={run.isPending}
            onClick={() => window.confirm(t("sites.resetConfirm", { name: s.name })) && act(async () => onEnrollCode(await call("POST", `${path}/enroll-code`, { reset: true })))}
          >
            <KeyRound /> {t("sites.resetKey")}
          </Button>
        )}
        <Button size="sm" variant="outline" disabled={run.isPending} onClick={() => act(() => call("PATCH", path, { enabled: !s.enabled }))}>
          {s.enabled ? t("sites.disable") : t("sites.enable")}
        </Button>
        <span className="flex-1" />
        <Button size="sm" variant="ghost" className="text-destructive" disabled={run.isPending} onClick={() => window.confirm(t("sites.deleteConfirm", { name: s.name })) && act(() => call("DELETE", path))}>
          <Trash2 /> {t("common.delete")}
        </Button>
      </div>
    </div>
  );
}

function Updates({ path, s, open, updates, releases, busy, act }: { path: string; s: Site; open?: Update; updates: Update[]; releases: Release[]; busy: boolean; act: (fn: () => Promise<unknown>) => void }) {
  const [version, setVersion] = useState("");
  const [now, setNow] = useState(false);
  return (
    <section className="grid gap-2">
      <h4 className="text-sm font-semibold">{t("sites.updates")}</h4>
      {open && (
        <div className="rounded-lg border px-3 py-2 text-sm">
          <span className={UPDATE_TONE[open.state]}>{t("sites.updateLine", { v: open.version, state: tx(`sites.us.${open.state}`, open.state) })}</span>
          {open.step && <span className="ml-1 text-muted-foreground">· {tx(`sites.step.${open.step}`, open.step)}</span>}
          {open.now && <span className="ml-1 text-xs text-amber-600">{t("sites.now")}</span>}
          {["approved", "waiting"].includes(open.state) && (
            <Button size="sm" variant="ghost" className="ml-2" disabled={busy} onClick={() => act(() => call("POST", `${path}/updates/${open.id}/cancel`))}>
              {t("common.cancel")}
            </Button>
          )}
        </div>
      )}
      {s.enrolled && releases.length > 0 && (
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (version) act(() => call("POST", `${path}/updates`, { version, now }));
          }}
        >
          <select className={input} aria-label={t("sites.release")} value={version} onChange={(e) => setVersion(e.target.value)}>
            <option value="">{t("sites.chooseRelease")}</option>
            {releases.map((r) => (
              <option key={r.id} value={r.version}>
                {r.version} ({r.channel}
                {r.migrations ? `, ${t("sites.migrates")}` : ""})
              </option>
            ))}
          </select>
          <label className="flex items-center gap-1 text-sm">
            <input type="checkbox" checked={now} onChange={(e) => setNow(e.target.checked)} /> {t("sites.outsideWindow")}
          </label>
          <Button size="sm" type="submit" disabled={busy || !version}>
            {t("sites.approve")}
          </Button>
        </form>
      )}
      <p className="text-xs text-muted-foreground">{t("sites.approveHelp")}</p>
      {updates.length > 0 && (
        <ul className="grid gap-1 text-xs">
          {updates.map((u) => (
            <li key={u.id}>
              <details>
                <summary className="cursor-pointer">
                  <span className="text-muted-foreground">{fmtDateTime(u.approvedAt)}</span> · {u.fromVersion ?? "?"} → <span className="font-mono">{u.version}</span> ·{" "}
                  <span className={UPDATE_TONE[u.state]}>{tx(`sites.us.${u.state}`, u.state)}</span>
                  {u.auto && <span className="ml-1 text-muted-foreground">({t("sites.auto")})</span>}
                  {u.error && <span className="ml-1 text-destructive">{u.error.slice(0, 120)}</span>}
                </summary>
                <ol className="ml-4 mt-1 grid gap-0.5">
                  {u.log.map((l, i) => (
                    <li key={i} className={l.ok ? "" : "text-destructive"}>
                      {fmtDateTime(l.at)} · {tx(`sites.step.${l.step}`, l.step)}
                      {l.detail ? ` — ${l.detail}` : ""}
                    </li>
                  ))}
                </ol>
              </details>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

// Step 3: the org's devices and apps this site's own zc8 holds (same ids as here); the agent applies them.
function Assignments({ path, s, busy, act }: { path: string; s: Site; busy: boolean; act: (fn: () => Promise<unknown>) => void }) {
  const [open, setOpen] = useState(false);
  const q = useQuery({
    queryKey: ["site-assign", path],
    queryFn: () => call<{ devices: { id: string; label: string; here: boolean; elsewhere: string | null }[]; apps: string[] }>("GET", `${path}/assignments`),
    enabled: open,
  });
  const [picked, setPicked] = useState<Set<string> | null>(null);
  const [apps, setApps] = useState<Set<string>>(new Set(s.apps));
  const [filter, setFilter] = useState("");
  const chosen = picked ?? new Set((q.data?.devices ?? []).filter((d) => d.here).map((d) => d.id));
  const shown = (q.data?.devices ?? []).filter((d) => !filter || d.label.toLowerCase().includes(filter.toLowerCase()));
  const ca = s.configApplied;
  return (
    <details className="rounded-lg border p-2" onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}>
      <summary className="cursor-pointer text-sm font-medium">
        {t("sites.assign")}
        {ca && (
          <span className={`ml-2 text-xs ${ca.ok ? "text-muted-foreground" : "text-destructive"}`}>
            {ca.ok ? t("sites.configOk", { n: ca.applied ?? 0, at: fmtDateTime(ca.at) }) : t("sites.configFailed", { error: ca.error ?? "" })}
          </span>
        )}
      </summary>
      <div className="mt-2 grid gap-3">
        <p className="text-xs text-muted-foreground">{t("sites.assignHelp")}</p>
        {!!ca?.skipped?.length && <p className="text-xs text-amber-600">{t("sites.skipped", { list: ca.skipped.join("; ") })}</p>}
        {q.isPending && open && <p className="text-sm text-muted-foreground">{t("common.loading")}</p>}
        {q.data && (
          <>
            <fieldset className="grid gap-1">
              <legend className="mb-1 text-xs font-medium text-muted-foreground">{t("sites.apps")}</legend>
              <div className="flex flex-wrap gap-3 text-sm">
                {q.data.apps.map((a) => (
                  <label key={a} className="flex items-center gap-1">
                    <input type="checkbox" checked={apps.has(a)} onChange={(e) => setApps((x) => { const n = new Set(x); if (e.target.checked) n.add(a); else n.delete(a); return n; })} />
                    {a}
                  </label>
                ))}
              </div>
            </fieldset>
            <fieldset className="grid gap-1">
              <legend className="mb-1 text-xs font-medium text-muted-foreground">{t("sites.devicesHere", { n: chosen.size })}</legend>
              <input className={`${input} max-w-xs`} placeholder={t("common.search")} value={filter} onChange={(e) => setFilter(e.target.value)} />
              <div className="grid max-h-64 gap-0.5 overflow-auto rounded border p-2 text-sm sm:grid-cols-2">
                {shown.map((d) => (
                  <label key={d.id} className="flex items-center gap-1">
                    <input type="checkbox" checked={chosen.has(d.id)} onChange={(e) => { const n = new Set(chosen); if (e.target.checked) n.add(d.id); else n.delete(d.id); setPicked(n); }} />
                    <span className="truncate">{d.label}</span>
                    {d.elsewhere && !chosen.has(d.id) && <span className="text-xs text-muted-foreground">({t("sites.atSite", { name: d.elsewhere })})</span>}
                  </label>
                ))}
              </div>
            </fieldset>
            <div>
              <Button
                size="sm"
                disabled={busy}
                onClick={() =>
                  act(async () => {
                    await call("PATCH", path, { apps: [...apps] });
                    await call("PUT", `${path}/devices`, { deviceIds: [...chosen] });
                    setPicked(null);
                    await q.refetch();
                  })
                }
              >
                {t("common.save")}
              </Button>
            </div>
          </>
        )}
      </div>
    </details>
  );
}

// Step 6: what a peer platform relays into this org.
function Share({ path, s, busy, act }: { path: string; s: Site; busy: boolean; act: (fn: () => Promise<unknown>) => void }) {
  const [scope, setScope] = useState(s.share.scope);
  const [devices, setDevices] = useState((s.share.devices ?? []).join("\n"));
  return (
    <section className="grid gap-2">
      <h4 className="text-sm font-semibold">{t("sites.share")}</h4>
      <div className="flex flex-wrap gap-4 text-sm">
        {(["public", "devices", "all"] as const).map((k) => (
          <label key={k} className="flex items-center gap-1">
            <input type="radio" name={`share-${s.id}`} checked={scope === k} onChange={() => setScope(k)} /> {t(`sites.shareScope.${k}`)}
          </label>
        ))}
      </div>
      {scope === "devices" && <textarea className={`${input} h-24 font-mono text-xs`} placeholder={t("sites.shareDevices")} value={devices} onChange={(e) => setDevices(e.target.value)} />}
      <p className="text-xs text-muted-foreground">{t("sites.shareHelp")}</p>
      <div>
        <Button size="sm" disabled={busy} onClick={() => act(() => call("PATCH", path, { share: { scope, ...(scope === "devices" ? { devices: devices.split(/[\s,]+/).filter(Boolean) } : {}) } }))}>
          {t("common.save")}
        </Button>
      </div>
    </section>
  );
}

const DAYS = [0, 1, 2, 3, 4, 5, 6];

function Policy({ path, s, releases, platform, busy, act }: { path: string; s: Site; releases: Release[]; platform: boolean; busy: boolean; act: (fn: () => Promise<unknown>) => void }) {
  const [channel, setChannel] = useState(s.channel);
  const [autoUpdate, setAutoUpdate] = useState(s.autoUpdate);
  const [w, setW] = useState<Window>(s.window);
  const [pinned, setPinned] = useState(s.pinnedVersion ?? "");
  const [canary, setCanary] = useState(s.canary);
  return (
    <details className="rounded-lg border p-2">
      <summary className="cursor-pointer text-sm font-medium">{t("sites.policy")}</summary>
      <form
        className="mt-2 grid gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          act(() => call("PATCH", path, { channel, autoUpdate, window: w, pinnedVersion: pinned, ...(platform ? { canary } : {}) }));
        }}
      >
        <div className="flex flex-wrap items-center gap-3 text-sm">
          <label className="flex items-center gap-1">
            {t("sites.channel")}
            <select className={input} value={channel} onChange={(e) => setChannel(e.target.value as Site["channel"])}>
              <option value="stable">{t("sites.stable")}</option>
              <option value="beta">{t("sites.beta")}</option>
            </select>
          </label>
          <label className="flex items-center gap-1">
            {t("sites.pin")}
            <select className={input} value={pinned} onChange={(e) => setPinned(e.target.value)}>
              <option value="">{t("sites.noPin")}</option>
              {releases.map((r) => (
                <option key={r.id} value={r.version}>
                  {r.version}
                </option>
              ))}
            </select>
          </label>
          <label className="flex items-center gap-1">
            <input type="checkbox" checked={autoUpdate} onChange={(e) => setAutoUpdate(e.target.checked)} /> {t("sites.autoUpdate")}
          </label>
          {platform && (
            <label className="flex items-center gap-1">
              <input type="checkbox" checked={canary} onChange={(e) => setCanary(e.target.checked)} /> {t("sites.canary")}
            </label>
          )}
        </div>
        <fieldset className="flex flex-wrap items-center gap-2 text-sm">
          <legend className="mb-1 text-xs text-muted-foreground">{t("sites.window")}</legend>
          {DAYS.map((d) => (
            <label key={d} className="flex items-center gap-1">
              <input type="checkbox" checked={w.days.includes(d)} onChange={(e) => setW({ ...w, days: e.target.checked ? [...w.days, d].sort() : w.days.filter((x) => x !== d) })} />
              {tx(`sites.day.${d}`, String(d))}
            </label>
          ))}
          <input type="time" className={input} aria-label={t("sites.start")} value={w.start} onChange={(e) => setW({ ...w, start: e.target.value })} />
          <label className="flex items-center gap-1">
            <input type="number" min={1} max={24} className={`${input} w-16`} value={w.hours} onChange={(e) => setW({ ...w, hours: Number(e.target.value) })} /> h
          </label>
          <input className={`${input} w-48`} aria-label={t("sites.tz")} value={w.tz} onChange={(e) => setW({ ...w, tz: e.target.value })} />
        </fieldset>
        <p className="text-xs text-muted-foreground">{t("sites.policyHelp")}</p>
        <div>
          <Button size="sm" type="submit" disabled={busy}>
            {t("common.save")}
          </Button>
        </div>
      </form>
    </details>
  );
}

function Commands({ path, s, commands, busy, act }: { path: string; s: Site; commands: Detail["commands"]; busy: boolean; act: (fn: () => Promise<unknown>) => void }) {
  const services = [...new Set((s.status?.components ?? []).map((c) => c.service).filter((x): x is string => !!x))].sort();
  const [service, setService] = useState(services[0] ?? "");
  const send = (command: string, args?: Record<string, unknown>) => act(() => call("POST", `${path}/commands`, { command, ...(args ? { args } : {}) }));
  const last = commands[0];
  return (
    <section className="grid gap-2">
      <h4 className="text-sm font-semibold">{t("sites.commands")}</h4>
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="outline" disabled={busy} onClick={() => send("status")}>
          <RefreshCw /> {t("sites.cmd.status")}
        </Button>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => send("resync")}>
          {t("sites.cmd.resync")}
        </Button>
        {s.kind === "site" && (
          <>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => send("backup")}>
              {t("sites.cmd.backup")}
            </Button>
            <select className={input} aria-label={t("sites.service")} value={service} onChange={(e) => setService(e.target.value)}>
              {services.map((x) => (
                <option key={x} value={x}>
                  {x}
                </option>
              ))}
            </select>
            <Button size="sm" variant="outline" disabled={busy || !service} onClick={() => send("logs", { service, lines: 200 })}>
              {t("sites.cmd.logs")}
            </Button>
            <Button size="sm" variant="outline" disabled={busy || !service} onClick={() => window.confirm(t("sites.restartConfirm", { service })) && send("restart", { service })}>
              {t("sites.cmd.restart")}
            </Button>
          </>
        )}
      </div>
      {s.state !== "online" && <p className="text-xs text-muted-foreground">{t("sites.queuedHelp")}</p>}
      {last && (
        <div className="rounded-lg border p-2 text-xs">
          <div>
            {fmtDateTime(last.createdAt)} · {tx(`sites.cmd.${last.command}`, last.command)} · {tx(`sites.cs.${last.state}`, last.state)}
            {last.result?.error && <span className="ml-1 text-destructive">{last.result.error}</span>}
          </div>
          {last.result?.data !== undefined && last.result.data !== null && (
            <pre className="mt-1 max-h-72 overflow-auto whitespace-pre-wrap rounded bg-muted/40 p-2">{typeof last.result.data === "string" ? last.result.data : JSON.stringify(last.result.data, null, 2)}</pre>
          )}
        </div>
      )}
    </section>
  );
}

// Platform console: signed releases (tools/zc-release sign -> release.json). Uploading checks the signature
// against Settings › Sites › sites.releaseKeys; withdrawing stops every update that hasn't started.
function ReleasesPanel() {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ["site-releases"],
    queryFn: () => call<{ releases: (Release & { keyId: string; body: { images: Record<string, string>; notes?: string; migrations: boolean; protocol: { min: number; max: number } } })[]; keys: number }>("GET", "/api/platform/sites/releases"),
  });
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const run = useMutation({
    mutationFn: (fn: () => Promise<unknown>) => fn(),
    onMutate: () => setError(null),
    onError: (e) => setError(e instanceof Error ? e.message : String(e)),
    onSettled: () => (qc.invalidateQueries({ queryKey: ["site-releases"] }), qc.invalidateQueries({ queryKey: ["sites"] })),
  });
  return (
    <AccordionItem title={t("sites.releases")} meta={q.data ? t("sites.releasesMeta", { n: q.data.releases.length, keys: q.data.keys }) : ""} remember="sites:releases">
      <div className="grid gap-3">
        <p className="text-sm text-muted-foreground">{t("sites.releasesHelp")}</p>
        {q.data && q.data.keys === 0 && <p className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm">{t("sites.noKeys")}</p>}
        {error && <p className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm">{error}</p>}
        <form
          className="grid gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            run.mutate(async () => {
              let env: unknown;
              try {
                env = JSON.parse(text);
              } catch {
                throw new Error(t("sites.notJson"));
              }
              await call("POST", "/api/platform/sites/releases", env);
              setText("");
            });
          }}
        >
          <textarea className={`${input} h-24 font-mono text-xs`} placeholder='{ "manifest": "…", "sig": "…", "key": "…" }' aria-label={t("sites.releaseFile")} value={text} onChange={(e) => setText(e.target.value)} />
          <div className="flex items-center gap-2">
            <label className="cursor-pointer text-sm text-primary hover:underline">
              <input type="file" accept="application/json,.json" className="hidden" onChange={(e) => void e.target.files?.[0]?.text().then(setText)} />
              {t("sites.chooseFile")}
            </label>
            <Button size="sm" type="submit" disabled={run.isPending || !text.trim()}>
              <Upload /> {t("sites.upload")}
            </Button>
          </div>
        </form>
        <ul className="grid gap-1 text-sm">
          {q.data?.releases.map((r) => (
            <li key={r.id} className="flex flex-wrap items-center gap-2 rounded border px-2 py-1">
              <span className={`font-mono ${r.withdrawn ? "line-through text-muted-foreground" : ""}`}>{r.version}</span>
              <span className="text-xs text-muted-foreground">
                {r.channel} · {t("sites.imagesN", { n: Object.keys(r.body.images).length })} · {t("sites.protocolRange", { min: r.body.protocol.min, max: r.body.protocol.max })}
                {r.body.migrations ? ` · ${t("sites.migrates")}` : ""} · {fmtDateTime(r.createdAt)}
              </span>
              {r.body.notes && <span className="text-xs">{r.body.notes}</span>}
              <span className="flex-1" />
              {!r.withdrawn && (
                <Button size="sm" variant="ghost" disabled={run.isPending} onClick={() => window.confirm(t("sites.withdrawConfirm", { v: r.version })) && run.mutate(() => call("POST", `/api/platform/sites/releases/${r.id}/withdraw`))}>
                  {t("sites.withdraw")}
                </Button>
              )}
            </li>
          ))}
        </ul>
      </div>
    </AccordionItem>
  );
}
