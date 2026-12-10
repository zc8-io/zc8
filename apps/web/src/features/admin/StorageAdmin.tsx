import { Fragment, useState } from "react";
import { queryOptions, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { DataClass } from "@zc8/types";
import { Button } from "@/components/ui/button";
import { API_URL, apiFetch } from "@/lib/api";
import { fmtDateTime, t } from "@/i18n";

// Data storage (D79 step 4; apps/api/src/routes/storage.ts): where each class of the org's -- or one team's --
// data lives, from a date on. Append-only: "Change" adds a route; older data keeps being read from where
// it was. Shadow mode until step 5: the readers only compare with these routes and log disagreements.

type Route = { id: string; teamId: string | null; dataClass: DataClass; serviceId: string | null; validFrom: string; note: string | null };
type Data = {
  classes: DataClass[];
  admin: boolean;
  locked: boolean;
  leadTeams: string[];
  teams: { id: string; slug: string; name: string }[];
  defaultPlace: string;
  services: { id: string; name: string; type: string; active: boolean; place: string; linked: boolean }[];
  routes: Route[];
  now: string;
};

export const storageQuery = (org: string) =>
  queryOptions({
    queryKey: ["storage", org],
    queryFn: async () => {
      const res = await apiFetch(`${API_URL}/api/orgs/${org}/storage`);
      if (!res.ok) throw new Error(`${res.status}`);
      return (await res.json()) as Data;
    },
  });

async function call(method: string, path: string, body?: unknown) {
  const res = await apiFetch(`${API_URL}${path}`, { method, headers: body === undefined ? {} : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const j = (await res.json().catch(() => null)) as { error?: string } | null;
  if (!res.ok) throw new Error(j?.error ?? `${res.status}`);
  return j;
}

const input = "rounded border bg-background px-2 py-1.5 text-sm";

// The route in effect now for (team, class): the team's latest started one, else the org's.
function current(routes: Route[], teamId: string | null, cls: DataClass, now: number) {
  const started = routes.filter((r) => r.dataClass === cls && new Date(r.validFrom).getTime() <= now);
  const pick = (tid: string | null) => started.filter((r) => r.teamId === tid).at(-1) ?? null;
  return (teamId ? pick(teamId) : null) ?? pick(null);
}

export function StorageTab({ org }: { org: string }) {
  const qc = useQueryClient();
  const q = useQuery(storageQuery(org));
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ teamId: string | null; cls: DataClass } | null>(null);
  const [showHistory, setShowHistory] = useState(false);
  const run = useMutation({
    mutationFn: (fn: () => Promise<unknown>) => fn(),
    onMutate: () => setError(null),
    onError: (e) => setError(e instanceof Error ? e.message : String(e)),
    onSettled: () => qc.invalidateQueries({ queryKey: ["storage", org] }),
  });
  if (q.isPending) return <p className="text-sm text-muted-foreground">{t("common.loading")}</p>;
  if (q.isError) return <p className="text-sm text-destructive">{q.error.message}</p>;
  const d = q.data;
  const now = new Date(d.now).getTime();
  const svc = new Map(d.services.map((s) => [s.id, s]));
  const homeLabel = (r: Route | null) => (!r ? t("storage.none") : r.serviceId === null ? `${t("storage.default")} · ${d.defaultPlace}` : `${svc.get(r.serviceId)?.name ?? "?"} · ${svc.get(r.serviceId)?.place ?? ""}`);
  // columns: the org, then every team that has its own routes (or that the viewer leads)
  const teamCols = d.teams.filter((tm) => d.routes.some((r) => r.teamId === tm.id) || d.leadTeams.includes(tm.id));
  const canEdit = (teamId: string | null) => d.admin || (!!teamId && d.leadTeams.includes(teamId));

  return (
    <div className="grid gap-3">
      <p className="text-sm text-muted-foreground">{t("storage.lead")}</p>
      <p className="rounded-md bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200">{t("storage.shadow")}</p>
      {error && <p className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm">{error}</p>}
      <div className="overflow-x-auto rounded border">
        <table className="w-full text-xs">
          <thead className="bg-muted/50 text-left text-muted-foreground">
            <tr>
              <th className="px-2 py-1.5 font-medium">{t("influx.col.class")}</th>
              <th className="px-2 py-1.5 font-medium">{t("storage.org")}</th>
              {teamCols.map((tm) => (
                <th key={tm.id} className="px-2 py-1.5 font-medium">{tm.name}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {d.classes.map((cls) => (
              <tr key={cls} className="border-t align-top">
                <td className="px-2 py-1.5 font-medium">{t(`influx.class.${cls}`)}</td>
                {[null, ...teamCols.map((tm) => tm.id)].map((teamId) => {
                  const r = current(d.routes, teamId, cls, now);
                  const own = r && r.teamId === teamId;
                  return (
                    <td key={teamId ?? "org"} className="px-2 py-1.5">
                      <div className={teamId && !own ? "text-muted-foreground" : ""}>{teamId && !own ? t("storage.inherits") : homeLabel(r)}</div>
                      {own && r && <div className="text-[11px] text-muted-foreground">{t("storage.since", { when: new Date(r.validFrom).getTime() <= 0 ? t("storage.always") : fmtDateTime(r.validFrom) })}</div>}
                      {canEdit(teamId) && (
                        <button type="button" className="mt-0.5 text-[11px] text-primary hover:underline" onClick={() => setEditing({ teamId, cls })}>
                          {t("storage.change")}
                        </button>
                      )}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {editing && (
        <ChangeForm
          data={d}
          teamName={editing.teamId ? (d.teams.find((tm) => tm.id === editing.teamId)?.name ?? "") : t("storage.org")}
          cls={editing.cls}
          busy={run.isPending}
          onCancel={() => setEditing(null)}
          onSave={(b) => run.mutate(async () => (await call("POST", `/api/orgs/${org}/storage/routes`, { teamId: editing.teamId, dataClass: editing.cls, ...b }), setEditing(null)))}
        />
      )}
      <div className="flex flex-wrap items-center gap-3 text-xs">
        <button type="button" className="text-primary hover:underline" onClick={() => setShowHistory(!showHistory)}>
          {showHistory ? t("storage.hideHistory") : t("storage.showHistory", { n: d.routes.length })}
        </button>
        {d.admin && (
          <label className="flex items-center gap-1.5">
            <input type="checkbox" checked={!d.locked} disabled={run.isPending} onChange={() => run.mutate(() => call("PATCH", `/api/orgs/${org}/storage/settings`, { teamLeads: d.locked }))} />
            {t("storage.teamLeads")}
          </label>
        )}
      </div>
      {showHistory && (
        <div className="overflow-x-auto rounded border">
          <table className="w-full text-xs">
            <tbody>
              {[...d.routes].reverse().map((r) => {
                const future = new Date(r.validFrom).getTime() > now;
                return (
                  <Fragment key={r.id}>
                    <tr className="border-t">
                      <td className="px-2 py-1">{new Date(r.validFrom).getTime() <= 0 ? t("storage.always") : fmtDateTime(r.validFrom)}{future && ` (${t("storage.scheduled")})`}</td>
                      <td className="px-2 py-1">{r.teamId ? (d.teams.find((tm) => tm.id === r.teamId)?.name ?? "?") : t("storage.org")}</td>
                      <td className="px-2 py-1">{t(`influx.class.${r.dataClass}`)}</td>
                      <td className="px-2 py-1">{homeLabel(r)}</td>
                      <td className="px-2 py-1 text-muted-foreground">{r.note}</td>
                      <td className="px-2 py-1 text-right">
                        {(d.admin || (future && r.teamId && d.leadTeams.includes(r.teamId))) && (
                          <Button size="xs" variant="ghost" className="text-destructive" disabled={run.isPending} onClick={() => window.confirm(t("storage.deleteConfirm")) && run.mutate(() => call("DELETE", `/api/orgs/${org}/storage/routes/${r.id}`))}>
                            {t("common.delete")}
                          </Button>
                        )}
                      </td>
                    </tr>
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function ChangeForm({ data, teamName, cls, busy, onCancel, onSave }: { data: Data; teamName: string; cls: DataClass; busy: boolean; onCancel: () => void; onSave: (b: { serviceId: string | null; validFrom?: string; note?: string }) => void }) {
  const [serviceId, setServiceId] = useState<string>("default");
  const [from, setFrom] = useState("");
  const [note, setNote] = useState("");
  return (
    <form
      className="grid gap-2 rounded-lg border p-3"
      onSubmit={(e) => {
        e.preventDefault();
        onSave({ serviceId: serviceId === "default" ? null : serviceId, ...(from ? { validFrom: new Date(from).toISOString() } : {}), ...(note ? { note } : {}) });
      }}
    >
      <div className="text-sm font-medium">{t("storage.changeTitle", { cls: t(`influx.class.${cls}`), who: teamName })}</div>
      <div className="flex flex-wrap items-center gap-2">
        <select className={input} value={serviceId} onChange={(e) => setServiceId(e.target.value)} aria-label={t("storage.home")}>
          <option value="default">{t("storage.default")} · {data.defaultPlace}</option>
          {data.services.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name} · {s.place}{s.type === "input.influxdb3" ? ` (${t("storage.readOnly")})` : ""}{!s.active ? ` (${t("storage.inactive")})` : ""}
            </option>
          ))}
        </select>
        <label className="flex items-center gap-1 text-xs text-muted-foreground">
          {t("storage.from")}
          <input type="datetime-local" className={input} value={from} onChange={(e) => setFrom(e.target.value)} />
        </label>
        <input className={`${input} min-w-48 flex-1`} placeholder={t("storage.note")} value={note} onChange={(e) => setNote(e.target.value)} maxLength={300} />
      </div>
      <p className="text-xs text-muted-foreground">{data.admin ? t("storage.changeHelpAdmin") : t("storage.changeHelpLead")}</p>
      <div className="flex gap-2">
        <Button size="sm" type="submit" disabled={busy}>{t("common.save")}</Button>
        <Button size="sm" type="button" variant="ghost" onClick={onCancel}>{t("common.cancel")}</Button>
      </div>
    </form>
  );
}
