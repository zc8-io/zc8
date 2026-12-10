import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { pmCall, pmConnectionsQuery, type PmConnection } from "@/lib/pm";
import { fmtDateTime, t } from "@/i18n";

// Administration > Integrations > OpenProject (DECISIONS.md D63): the org's OpenProject instance --
// host + an API token (OpenProject: My account > Access tokens > API), like a ChirpStack server.
// The token is write-only. zc8 mirrors its projects and work packages every 5 minutes; tasks are
// never created in zc8, only in OpenProject (from the Tasks tab or a device/asset).

const input = "rounded border bg-background px-2 py-1.5 text-sm";

export function OpenProjectAdmin({ org }: { org: string }) {
  const qc = useQueryClient();
  const q = useQuery(pmConnectionsQuery(org));
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const run = useMutation({
    mutationFn: (fn: () => Promise<unknown>) => fn(),
    onMutate: () => (setError(null), setInfo(null)),
    onError: (e) => setError((e as Error).message),
    onSettled: () => qc.invalidateQueries({ queryKey: ["pm", org] }),
  });
  if (q.isPending) return <p className="text-sm text-muted-foreground">{t("common.loading")}</p>;
  if (q.isError) return <p className="text-sm text-destructive">{q.error.message}</p>;
  const busy = run.isPending;
  return (
    <div className="space-y-3">
      <p className="text-xs text-muted-foreground">{t("pm.admin.help")}</p>
      {error && <p className="rounded bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</p>}
      {info && <p className="rounded bg-emerald-500/10 px-3 py-2 text-sm text-emerald-700 dark:text-emerald-300">{info}</p>}
      {q.data.connections.length === 0 && <p className="text-sm text-muted-foreground">{t("pm.admin.none")}</p>}
      <ul className="divide-y">
        {q.data.connections.map((c) => (
          <ConnectionRow
            key={c.id}
            c={c}
            busy={busy}
            onSync={() => run.mutate(async () => {
              const r = await pmCall<{ projects: number; changed: number; total: number; removed: number }>("POST", `/api/orgs/${org}/pm/connections/${c.id}/sync`);
              setInfo(t("pm.admin.synced", { projects: r.projects, total: r.total, changed: r.changed }));
            })}
            onPatch={(body) => run.mutate(() => pmCall("PATCH", `/api/orgs/${org}/pm/connections/${c.id}`, body))}
            onDelete={() => confirm(t("pm.admin.deleteConfirm", { name: c.name })) && run.mutate(() => pmCall("DELETE", `/api/orgs/${org}/pm/connections/${c.id}`))}
          />
        ))}
      </ul>
      <NewConnection busy={busy} onCreate={(body) => run.mutate(() => pmCall("POST", `/api/orgs/${org}/pm/connections`, body))} />
    </div>
  );
}

function ConnectionRow({ c, busy, onSync, onPatch, onDelete }: { c: PmConnection; busy: boolean; onSync: () => void; onPatch: (b: Record<string, unknown>) => void; onDelete: () => void }) {
  const [token, setToken] = useState("");
  const [projects, setProjects] = useState(c.projects.join(", "));
  const [linkField, setLinkField] = useState(c.linkField ?? "");
  return (
    <li className="space-y-2 py-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span>
          <span className="font-medium">{c.name}</span>{" "}
          <a href={c.baseUrl} target="_blank" rel="noreferrer" className="text-xs text-primary hover:underline">{c.baseUrl}</a>
          <span className="block text-xs text-muted-foreground">
            {t("pm.admin.counts", { open: c.open, total: c.tasks })} · {c.lastSyncAt ? t("pm.admin.lastSync", { at: fmtDateTime(c.lastSyncAt) }) : t("pm.admin.neverSynced")}
            {!c.enabled && ` · ${t("pm.admin.paused")}`}
          </span>
          {c.lastError && <span className="block text-xs text-destructive">{c.lastError}</span>}
        </span>
        <span className="flex gap-1">
          <Button size="xs" variant="outline" disabled={busy} onClick={onSync}>{t("pm.admin.syncNow")}</Button>
          <Button size="xs" variant="outline" disabled={busy} onClick={() => onPatch({ enabled: !c.enabled })}>{c.enabled ? t("pm.admin.pause") : t("pm.admin.resume")}</Button>
          <Button size="xs" variant="destructive" disabled={busy} onClick={onDelete}>{t("common.delete")}</Button>
        </span>
      </div>
      <div className="flex flex-wrap items-end gap-2">
        <label className="flex flex-col gap-1 text-xs text-muted-foreground">
          {t("pm.admin.projects")}
          <input value={projects} onChange={(e) => setProjects(e.target.value)} placeholder={t("pm.admin.projectsAll")} className={`${input} w-64`} />
        </label>
        <label className="flex flex-col gap-1 text-xs text-muted-foreground">
          {t("pm.admin.linkField")}
          <input value={linkField} onChange={(e) => setLinkField(e.target.value)} placeholder="customField7" className={`${input} w-36`} />
        </label>
        <label className="flex flex-col gap-1 text-xs text-muted-foreground">
          {t("pm.admin.newToken")}
          <input type="password" value={token} onChange={(e) => setToken(e.target.value)} autoComplete="off" className={`${input} w-56`} />
        </label>
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => {
            onPatch({ projects: splitList(projects), linkField: linkField.trim() || null, ...(token ? { apiToken: token } : {}) });
            setToken("");
          }}
        >
          {t("common.save")}
        </Button>
      </div>
    </li>
  );
}

const splitList = (s: string) => s.split(/[,\s]+/).map((x) => x.trim()).filter(Boolean);

function NewConnection({ busy, onCreate }: { busy: boolean; onCreate: (b: Record<string, unknown>) => void }) {
  const [f, setF] = useState({ name: "OpenProject", baseUrl: "", apiToken: "", projects: "" });
  return (
    <form
      className="flex flex-wrap items-end gap-2 rounded bg-muted/40 p-3"
      onSubmit={(e) => {
        e.preventDefault();
        onCreate({ name: f.name, baseUrl: f.baseUrl, apiToken: f.apiToken, projects: splitList(f.projects) });
        setF({ ...f, apiToken: "" });
      }}
    >
      <label className="flex flex-col gap-1 text-xs text-muted-foreground">
        {t("pm.admin.name")}
        <input required value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} className={`${input} w-40`} />
      </label>
      <label className="flex flex-col gap-1 text-xs text-muted-foreground">
        {t("pm.admin.url")}
        <input required type="url" placeholder="https://openproject.example.org" value={f.baseUrl} onChange={(e) => setF({ ...f, baseUrl: e.target.value })} className={`${input} w-72`} />
      </label>
      <label className="flex flex-col gap-1 text-xs text-muted-foreground">
        {t("pm.admin.token")}
        <input required type="password" value={f.apiToken} onChange={(e) => setF({ ...f, apiToken: e.target.value })} autoComplete="off" className={`${input} w-56`} />
      </label>
      <label className="flex flex-col gap-1 text-xs text-muted-foreground">
        {t("pm.admin.projects")}
        <input value={f.projects} onChange={(e) => setF({ ...f, projects: e.target.value })} placeholder={t("pm.admin.projectsAll")} className={`${input} w-56`} />
      </label>
      <Button type="submit" size="sm" disabled={busy}>{t("pm.admin.connect")}</Button>
      <p className="w-full text-xs text-muted-foreground">{t("pm.admin.tokenHelp")}</p>
    </form>
  );
}
