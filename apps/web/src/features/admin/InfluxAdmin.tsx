import { useState } from "react";
import { queryOptions, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Database, Pencil, Plus, RefreshCw, Trash2 } from "lucide-react";
import { DATA_CLASS_CODES, INFLUX_DB_ROLES, INFLUX_RETENTION, influxDbName, type DataClass, type InfluxDbRole } from "@zc8/types";
import { Button } from "@/components/ui/button";
import { AccordionItem } from "@/components/ui/accordion";
import { API_URL, apiFetch } from "@/lib/api";
import { fmtDateTime, t } from "@/i18n";

// InfluxDB 3 instances (D79 step 1; apps/api/src/routes/influx.ts; docs engineering/influxdb): servers
// zc8 lists, creates and deletes databases on. Org admins manage their org's own instances and see the
// platform databases assigned to them; the platform console manages the shared ones. The admin token
// is write-only. InfluxDB 3 Core: at most 5 databases per instance, retention fixed at creation.

const CORE_DB_LIMIT = 5;
const input = "rounded border bg-background px-2 py-1.5 text-sm";

type Db = { name: string; retention: string | null; tables: string[] | null; dataClass: DataClass | null; role: InfluxDbRole | null; org: string | null; createdByZc8: boolean };
type Instance = {
  id: string;
  name: string;
  flavor: string;
  org: string | null;
  shared: boolean;
  editable: boolean;
  url: string | null;
  hasToken: boolean;
  manage: boolean;
  ok: boolean | null;
  version: string | null;
  checkedAt: string | null;
  error: string | null;
  databases: Db[];
};
type Data = { instances: Instance[]; classes: Record<DataClass, { main: string; audit: string }>; orgs?: string[] };

export const influxQuery = (base: string) =>
  queryOptions({
    queryKey: ["influx", base],
    queryFn: async () => {
      const res = await apiFetch(`${API_URL}${base}`);
      if (!res.ok) throw new Error(`${res.status}`);
      return (await res.json()) as Data;
    },
    refetchInterval: 60_000,
  });

async function call<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await apiFetch(`${API_URL}${path}`, { method, headers: body === undefined ? {} : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const j = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!res.ok) throw new Error(j?.error ?? `${res.status}`);
  return j as T;
}

export function InfluxInstancesTab({ base, platform = false }: { base: string; platform?: boolean }) {
  const qc = useQueryClient();
  const q = useQuery(influxQuery(base));
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const run = useMutation({
    mutationFn: (fn: () => Promise<unknown>) => fn(),
    onMutate: () => (setError(null), setNote(null)),
    onError: (e) => setError(e instanceof Error ? e.message : String(e)),
    onSettled: () => qc.invalidateQueries({ queryKey: ["influx", base] }),
  });
  const act = (fn: () => Promise<unknown>) => run.mutate(fn);
  const list = q.data?.instances ?? [];

  return (
    <div className="grid gap-3">
      <div className="flex flex-wrap items-start gap-3">
        <p className="min-w-0 flex-1 text-sm text-muted-foreground">{platform ? t("influx.leadPlatform") : t("influx.lead")}</p>
        <Button size="sm" onClick={() => setAdding(!adding)}>
          <Plus /> {t("influx.add")}
        </Button>
      </div>
      {error && <p className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm">{error}</p>}
      {note && <p className="rounded-lg border bg-muted/40 px-3 py-2 text-sm">{note}</p>}
      {adding && <InstanceForm busy={run.isPending} onCancel={() => setAdding(false)} onSave={(b) => act(async () => (await call("POST", base, b), setAdding(false)))} />}
      {q.isPending && <p className="text-sm text-muted-foreground">{t("common.loading")}</p>}
      {q.isError && <p className="text-sm text-destructive">{q.error.message}</p>}
      {q.isSuccess && list.length === 0 && !adding && <p className="rounded-xl border border-dashed p-6 text-center text-sm text-muted-foreground">{platform ? t("influx.emptyPlatform") : t("influx.empty")}</p>}
      {list.map((i) => (
        <InstanceItem key={i.id} base={base} i={i} data={q.data!} platform={platform} busy={run.isPending} act={act} setNote={setNote} />
      ))}
    </div>
  );
}

function InstanceForm({ i, busy, onCancel, onSave }: { i?: Instance; busy: boolean; onCancel: () => void; onSave: (b: Record<string, unknown>) => void }) {
  const [name, setName] = useState(i?.name ?? "");
  const [url, setUrl] = useState(i?.url ?? "http://");
  const [token, setToken] = useState("");
  const [manage, setManage] = useState(i?.manage ?? true);
  return (
    <form
      className="grid gap-2 rounded-lg border p-3"
      onSubmit={(e) => {
        e.preventDefault();
        onSave({ name, url, manage, ...(token ? { token } : {}) });
      }}
    >
      <div className="grid gap-2 sm:grid-cols-3">
        <input required className={input} placeholder={t("influx.name")} aria-label={t("influx.name")} value={name} onChange={(e) => setName(e.target.value)} />
        <input required className={`${input} font-mono`} placeholder="http://influxdb3-core:8181" aria-label={t("influx.url")} value={url} onChange={(e) => setUrl(e.target.value)} />
        <input
          type="password"
          autoComplete="new-password"
          className={input}
          placeholder={i?.hasToken ? t("influx.tokenKeep") : t("influx.token")}
          aria-label={t("influx.token")}
          value={token}
          onChange={(e) => setToken(e.target.value)}
        />
      </div>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={manage} onChange={(e) => setManage(e.target.checked)} /> {t("influx.manage")}
      </label>
      <p className="text-xs text-muted-foreground">{t("influx.formHelp")}</p>
      <div className="flex gap-2">
        <Button size="sm" type="submit" disabled={busy}>
          {busy ? t("influx.checking") : t("common.save")}
        </Button>
        <Button size="sm" type="button" variant="ghost" onClick={onCancel}>
          {t("common.cancel")}
        </Button>
      </div>
    </form>
  );
}

function InstanceItem({ base, i, data, platform, busy, act, setNote }: { base: string; i: Instance; data: Data; platform: boolean; busy: boolean; act: (fn: () => Promise<unknown>) => void; setNote: (s: string) => void }) {
  const [editing, setEditing] = useState(false);
  const used = i.databases.length;
  const canManage = i.editable && i.manage;
  return (
    <AccordionItem
      variant="inner"
      remember={`influx:${i.id}`}
      title={
        <span className="flex items-center gap-2">
          <span className={`size-2.5 shrink-0 rounded-full ${i.ok ? "bg-emerald-500" : i.ok === false ? "bg-red-500" : "bg-muted-foreground/40"}`} aria-hidden />
          {i.name}
        </span>
      }
      badge={
        <>
          <span className="rounded bg-muted px-1.5 py-0.5 text-xs font-normal">{t("influx.flavor.core")}</span>
          {i.shared ? <span className="rounded-full bg-accent px-2 text-xs font-normal text-accent-foreground">{t("influx.shared")}</span> : platform && i.org && <span className="rounded-full bg-muted px-2 text-xs font-normal">{i.org}</span>}
          {!i.manage && <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-xs font-normal text-amber-700 dark:text-amber-300">{t("influx.readOnly")}</span>}
        </>
      }
      meta={`${i.ok === false ? t("influx.unreachable") : (i.version ?? "")} · ${i.editable ? t("influx.dbUsage", { n: used, max: CORE_DB_LIMIT }) : t("influx.dbCount", { n: used })}`}
    >
      <div className="grid gap-3">
        <div className="flex flex-wrap items-start justify-between gap-2 text-xs text-muted-foreground">
          <div className="min-w-0 space-y-0.5">
            {i.url && <p className="truncate font-mono">{i.url}</p>}
            <p>{i.checkedAt ? t("influx.checkedAt", { when: fmtDateTime(i.checkedAt) }) : t("influx.neverChecked")}</p>
            {i.error && <p className="text-destructive">{i.error}</p>}
          </div>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" disabled={busy} onClick={() => act(async () => {
              const r = await call<{ ok: boolean; version?: string; error?: string }>("POST", `${base}/${i.id}/test`);
              setNote(r.ok ? t("influx.testOk", { name: i.name, version: r.version ?? "" }) : t("influx.testFail", { name: i.name, error: r.error ?? "" }));
            })}>
              <RefreshCw /> {t("influx.test")}
            </Button>
            {i.editable && (
              <>
                <Button size="sm" variant="outline" onClick={() => setEditing(!editing)}>
                  <Pencil /> {t("common.edit")}
                </Button>
                <Button size="sm" variant="ghost" className="text-destructive" disabled={busy} onClick={() => window.confirm(t("influx.forgetConfirm", { name: i.name })) && act(() => call("DELETE", `${base}/${i.id}`))}>
                  <Trash2 /> {t("influx.forget")}
                </Button>
              </>
            )}
          </div>
        </div>
        {editing && <InstanceForm i={i} busy={busy} onCancel={() => setEditing(false)} onSave={(b) => act(async () => (await call("PATCH", `${base}/${i.id}`, b), setEditing(false)))} />}

        <div className="overflow-x-auto rounded border">
          <table className="w-full text-xs">
            <thead className="bg-muted/50 text-left text-muted-foreground">
              <tr>
                <th className="px-2 py-1.5 font-medium">{t("influx.col.database")}</th>
                <th className="px-2 py-1.5 font-medium">{t("influx.col.class")}</th>
                <th className="px-2 py-1.5 font-medium">{t("influx.col.role")}</th>
                <th className="px-2 py-1.5 font-medium">{t("influx.col.retention")}</th>
                <th className="px-2 py-1.5 font-medium">{t("influx.col.tables")}</th>
                {platform && i.shared && <th className="px-2 py-1.5 font-medium">{t("influx.col.org")}</th>}
                <th />
              </tr>
            </thead>
            <tbody>
              {i.databases.length === 0 && (
                <tr>
                  <td colSpan={7} className="px-2 py-3 text-center text-muted-foreground">{t("influx.noDatabases")}</td>
                </tr>
              )}
              {i.databases.map((d) => (
                <tr key={d.name} className="border-t align-middle">
                  <td className="px-2 py-1.5 font-mono">
                    <Database className="mr-1 inline size-3.5 text-muted-foreground" />
                    {d.name}
                  </td>
                  <td className="px-2 py-1.5">
                    {i.editable ? (
                      <select className={`${input} h-7 py-0 text-xs`} value={d.dataClass ?? ""} aria-label={t("influx.col.class")} disabled={busy} onChange={(e) => act(() => call("PATCH", `${base}/${i.id}/databases/${encodeURIComponent(d.name)}`, { dataClass: e.target.value || null }))}>
                        <option value="">—</option>
                        {DATA_CLASS_CODES.map((c) => (
                          <option key={c} value={c}>{t(`influx.class.${c}`)}</option>
                        ))}
                      </select>
                    ) : d.dataClass ? t(`influx.class.${d.dataClass}`) : "—"}
                  </td>
                  <td className="px-2 py-1.5">
                    {i.editable ? (
                      <select className={`${input} h-7 py-0 text-xs`} value={d.role ?? ""} aria-label={t("influx.col.role")} disabled={busy} onChange={(e) => act(() => call("PATCH", `${base}/${i.id}/databases/${encodeURIComponent(d.name)}`, { role: e.target.value || null }))}>
                        <option value="">—</option>
                        {INFLUX_DB_ROLES.map((r) => (
                          <option key={r} value={r}>{t(`influx.role.${r}`)}</option>
                        ))}
                      </select>
                    ) : d.role ? t(`influx.role.${d.role as InfluxDbRole}`) : "—"}
                  </td>
                  <td className="px-2 py-1.5 tabular-nums">{d.retention ?? t("influx.forever")}</td>
                  <td className="px-2 py-1.5" title={d.tables?.join(", ")}>{d.tables ? d.tables.length : "—"}</td>
                  {platform && i.shared && (
                    <td className="px-2 py-1.5">
                      <select className={`${input} h-7 py-0 text-xs`} value={d.org ?? ""} aria-label={t("influx.col.org")} disabled={busy} onChange={(e) => act(() => call("PATCH", `${base}/${i.id}/databases/${encodeURIComponent(d.name)}`, { org: e.target.value || null }))}>
                        <option value="">{t("influx.unassigned")}</option>
                        {(data.orgs ?? []).map((o) => (
                          <option key={o} value={o}>{o}</option>
                        ))}
                      </select>
                    </td>
                  )}
                  <td className="px-2 py-1.5 text-right">
                    {canManage && (
                      <Button
                        size="xs"
                        variant="ghost"
                        className="text-destructive"
                        disabled={busy}
                        onClick={() => {
                          const typed = window.prompt(t("influx.deletePrompt", { name: d.name }));
                          if (typed !== null) act(() => call("DELETE", `${base}/${i.id}/databases/${encodeURIComponent(d.name)}`, { confirm: typed }));
                        }}
                      >
                        {t("common.delete")}
                      </Button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {canManage && <CreateDatabases base={base} i={i} data={data} platform={platform} busy={busy} act={act} setNote={setNote} />}
        {i.editable && !i.manage && <p className="text-xs text-muted-foreground">{t("influx.readOnlyHelp")}</p>}
      </div>
    </AccordionItem>
  );
}

function CreateDatabases({ base, i, data, platform, busy, act, setNote }: { base: string; i: Instance; data: Data; platform: boolean; busy: boolean; act: (fn: () => Promise<unknown>) => void; setNote: (s: string) => void }) {
  const [cls, setCls] = useState<DataClass>("iot");
  const [org, setOrg] = useState("");
  const [name, setName] = useState("");
  const [retention, setRetention] = useState("");
  const [dbClass, setDbClass] = useState<string>("");
  const [role, setRole] = useState<string>("");
  const r = data.classes[cls];
  // the class's retention is only the default: each server chooses its own when the databases are created
  const [mainRet, setMainRet] = useState<string>(r.main);
  const [auditRet, setAuditRet] = useState<string>(r.audit);
  const pickClass = (c: DataClass) => (setCls(c), setMainRet(data.classes[c].main), setAuditRet(data.classes[c].audit));
  const layoutBad = [mainRet, auditRet].some((x) => x !== "" && !INFLUX_RETENTION.test(x));
  const retentionBad = retention !== "" && !INFLUX_RETENTION.test(retention);
  const orgPick = platform && i.shared && (
    <select className={input} value={org} onChange={(e) => setOrg(e.target.value)} aria-label={t("influx.col.org")}>
      <option value="">{t("influx.unassigned")}</option>
      {(data.orgs ?? []).map((o) => (
        <option key={o} value={o}>{o}</option>
      ))}
    </select>
  );
  return (
    <div className="grid gap-3 rounded-lg bg-muted/40 p-3">
      <div className="grid gap-2">
        <div className="text-sm font-medium">{t("influx.layout.title")}</div>
        <p className="text-xs text-muted-foreground">{t("influx.layout.help")}</p>
        <div className="flex flex-wrap items-center gap-2">
          <select className={input} value={cls} onChange={(e) => pickClass(e.target.value as DataClass)} aria-label={t("influx.col.class")}>
            {DATA_CLASS_CODES.map((c) => (
              <option key={c} value={c}>{t(`influx.class.${c}`)}</option>
            ))}
          </select>
          <label className="flex items-center gap-1 text-xs text-muted-foreground">
            {influxDbName(cls, "main")}
            <input className={`${input} w-20 font-mono ${mainRet !== "" && !INFLUX_RETENTION.test(mainRet) ? "border-destructive" : ""}`} value={mainRet} placeholder={t("influx.forever")} onChange={(e) => setMainRet(e.target.value.trim())} aria-label={t("influx.layout.mainRetention")} />
          </label>
          <label className="flex items-center gap-1 text-xs text-muted-foreground">
            {influxDbName(cls, "audit")}
            <input className={`${input} w-20 font-mono ${auditRet !== "" && !INFLUX_RETENTION.test(auditRet) ? "border-destructive" : ""}`} value={auditRet} placeholder={t("influx.forever")} onChange={(e) => setAuditRet(e.target.value.trim())} aria-label={t("influx.layout.auditRetention")} />
          </label>
          {orgPick}
          <Button
            size="sm"
            disabled={busy || layoutBad}
            onClick={() => act(async () => {
              const res = await call<{ created: string[] }>("POST", `${base}/${i.id}/layout`, { dataClass: cls, mainRetention: mainRet, auditRetention: auditRet, ...(org ? { org } : {}) });
              setNote(res.created.length ? t("influx.layout.created", { names: res.created.join(", ") }) : t("influx.layout.exists"));
            })}
          >
            {t("influx.layout.create", { main: influxDbName(cls, "main"), mainRet: mainRet || "∞", audit: influxDbName(cls, "audit"), auditRet: auditRet || "∞" })}
          </Button>
        </div>
      </div>
      <form
        className="grid gap-2 border-t pt-3"
        onSubmit={(e) => {
          e.preventDefault();
          act(async () => {
            await call("POST", `${base}/${i.id}/databases`, { name, retention: retention || null, dataClass: dbClass || null, role: role || null, ...(org ? { org } : {}) });
            setName("");
            setRetention("");
          });
        }}
      >
        <div className="text-sm font-medium">{t("influx.newDb.title")}</div>
        <div className="flex flex-wrap items-center gap-2">
          <input required className={`${input} font-mono`} placeholder={t("influx.newDb.name")} aria-label={t("influx.newDb.name")} value={name} onChange={(e) => setName(e.target.value)} />
          <input className={`${input} w-28 font-mono ${retentionBad ? "border-destructive" : ""}`} placeholder="90d" aria-label={t("influx.col.retention")} value={retention} onChange={(e) => setRetention(e.target.value.trim())} />
          <select className={input} value={dbClass} onChange={(e) => setDbClass(e.target.value)} aria-label={t("influx.col.class")}>
            <option value="">{t("influx.col.class")}: —</option>
            {DATA_CLASS_CODES.map((c) => (
              <option key={c} value={c}>{t(`influx.class.${c}`)}</option>
            ))}
          </select>
          <select className={input} value={role} onChange={(e) => setRole(e.target.value)} aria-label={t("influx.col.role")}>
            <option value="">{t("influx.col.role")}: —</option>
            {INFLUX_DB_ROLES.map((x) => (
              <option key={x} value={x}>{t(`influx.role.${x}`)}</option>
            ))}
          </select>
          {orgPick}
          <Button size="sm" type="submit" disabled={busy || retentionBad || !name}>
            {t("influx.newDb.create")}
          </Button>
        </div>
        <p className="text-xs text-muted-foreground">{t("influx.newDb.help")}</p>
      </form>
    </div>
  );
}
