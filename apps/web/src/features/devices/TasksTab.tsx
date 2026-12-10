import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ExternalLink } from "lucide-react";
import { Button } from "@/components/ui/button";
import { registryFetch } from "@/features/registry/api";
import type { Asset, Device, Sensor } from "@/features/registry/types";
import { pmCall, pmConnectionsQuery, pmTasksQuery, type PmLinkKind, type PmTask } from "@/lib/pm";
import { fmtDate, fmtDateTime, t } from "@/i18n";
import { cn } from "@/lib/utils";

// Devices > Tasks (DECISIONS.md D63): the org's OpenProject work, mirrored -- what is open, what it
// concerns (device / asset / sensor chips, from the "zc8:{kind}:{uuid}" tokens in each work package),
// a form that opens a new task IN OpenProject, and the devices that are not installed yet (no asset),
// each with its installation task or a button to open one.

const input = "rounded border bg-background px-2 py-1.5 text-sm";
const NONE: never[] = [];
type Link = { kind: PmLinkKind; id: string };
const deviceName = (d: Device) => `${d.device_model} · ${d.serial_number || d.dev_eui || d.gateway_id || d.id.slice(-6)}`;

export function TasksTab({ org }: { org: string }) {
  const conns = useQuery(pmConnectionsQuery(org));
  const [open, setOpen] = useState<"1" | "0" | "all">("1");
  const [q, setQ] = useState("");
  const [draft, setDraft] = useState<{ subject: string; description: string; links: Link[] } | null>(null);
  const tasks = useQuery({ ...pmTasksQuery(org, { open, q: q.trim() || undefined }), enabled: !!conns.data?.connections.length });
  const devices = useQuery({ queryKey: ["registry", "devices"], queryFn: () => registryFetch<Device[]>("/devices") }).data ?? (NONE as Device[]);
  const assets = useQuery({ queryKey: ["registry", "assets"], queryFn: () => registryFetch<Asset[]>("/assets") }).data ?? (NONE as Asset[]);
  const sensors = useQuery({ queryKey: ["registry", "sensors"], queryFn: () => registryFetch<Sensor[]>("/sensors") }).data ?? (NONE as Sensor[]);

  const names = useMemo(() => {
    const dev = new Map(devices.map((d) => [d.id, deviceName(d)]));
    return {
      device: dev,
      asset: new Map(assets.map((a) => [a.id, a.asset_name])),
      sensor: new Map(sensors.map((s) => [s.id, `${s.sensor_name || s.sensor_type} · ${dev.get(s.device_id) ?? "?"}`])),
      item: new Map<string, string>(),
    } satisfies Record<PmLinkKind, Map<string, string>>;
  }, [devices, assets, sensors]);

  if (conns.isPending) return <p className="text-sm text-muted-foreground">{t("common.loading")}</p>;
  if (conns.isError) return <p className="text-sm text-destructive">{conns.error.message}</p>;
  if (!conns.data.connections.length)
    return <p className="rounded-xl border bg-card p-4 text-sm text-muted-foreground">{conns.data.canAdmin ? t("pm.tab.noConnectionAdmin") : t("pm.tab.noConnection")}</p>;

  const list = tasks.data?.tasks ?? [];
  return (
    <div className="space-y-6">
      <section>
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <nav className="flex rounded-lg border p-0.5 text-sm">
            {(["1", "0", "all"] as const).map((k) => (
              <button key={k} type="button" onClick={() => setOpen(k)} className={cn("rounded-md px-3 py-1", open === k ? "bg-primary text-primary-foreground" : "hover:bg-muted")}>
                {t(`pm.tab.filter.${k}`)}
              </button>
            ))}
          </nav>
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={t("pm.tab.search")} className={`${input} w-72`} />
          <span className="text-xs text-muted-foreground">{tasks.isFetching ? t("common.loading") : t("pm.tab.count", { n: list.length })}</span>
          <Button size="sm" className="ml-auto" onClick={() => setDraft({ subject: "", description: "", links: [] })}>{t("pm.tab.new")}</Button>
        </div>
        {draft && <NewTask org={org} conns={conns.data.connections.filter((c) => c.enabled)} initial={draft} names={names} devices={devices} assets={assets} onDone={() => setDraft(null)} />}
        {tasks.isError && <p className="text-sm text-destructive">{tasks.error.message}</p>}
        <div className="max-h-[60vh] overflow-auto rounded-lg border">
          <table className="w-full text-sm">
            <thead className="sticky top-0 bg-background">
              <tr className="border-b text-left text-xs uppercase text-muted-foreground">
                <th className="p-2">#</th>
                <th className="p-2">{t("pm.tab.subject")}</th>
                <th className="p-2">{t("pm.tab.status")}</th>
                <th className="p-2">{t("pm.tab.assignee")}</th>
                <th className="p-2">{t("pm.tab.due")}</th>
                <th className="p-2">{t("pm.tab.linked")}</th>
                <th className="p-2">{t("pm.tab.updated")}</th>
              </tr>
            </thead>
            <tbody>
              {list.map((tk) => (
                <TaskRow key={tk.id} tk={tk} names={names} />
              ))}
              {!list.length && !tasks.isPending && (
                <tr>
                  <td colSpan={7} className="p-4 text-center text-muted-foreground">{t("pm.tab.empty")}</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>
      <NotInstalled org={org} devices={devices} onCreate={(d) => setDraft({ subject: t("pm.tab.installSubject", { name: deviceName(d) }), description: t("pm.tab.installBody"), links: [{ kind: "device", id: d.id }] })} />
    </div>
  );
}

function TaskRow({ tk, names }: { tk: PmTask; names: Record<PmLinkKind, Map<string, string>> }) {
  return (
    <tr className={cn("border-b align-top hover:bg-muted/40", tk.isClosed && "text-muted-foreground")}>
      <td className="p-2 font-mono text-xs">
        <a href={tk.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-primary hover:underline">
          {tk.externalId} <ExternalLink className="size-3" />
        </a>
      </td>
      <td className="p-2">
        <span className="font-medium">{tk.subject}</span>
        <span className="block text-xs text-muted-foreground">{[tk.projectName, tk.type, tk.priority].filter(Boolean).join(" · ")}</span>
      </td>
      <td className="p-2 text-xs">
        {tk.status ?? "—"}
        {tk.percentDone !== null && <span className="block text-muted-foreground">{tk.percentDone}%</span>}
      </td>
      <td className="p-2 text-xs">{tk.assignee ?? <span className="text-muted-foreground">—</span>}</td>
      <td className="whitespace-nowrap p-2 text-xs">{tk.dueDate ? fmtDate(tk.dueDate) : "—"}</td>
      <td className="p-2">
        <div className="flex flex-wrap gap-1">
          {tk.links.map((l) => (
            <span key={`${l.kind}:${l.id}`} className="rounded-full border px-2 py-0.5 text-xs" title={`zc8:${l.kind}:${l.id}`}>
              {t(`pm.kind.${l.kind}`)}: {names[l.kind].get(l.id) ?? l.id.slice(-8)}
            </span>
          ))}
          {!tk.links.length && <span className="text-xs text-muted-foreground">—</span>}
        </div>
      </td>
      <td className="whitespace-nowrap p-2 text-xs text-muted-foreground">{tk.updatedAtExt ? fmtDateTime(tk.updatedAtExt) : "—"}</td>
    </tr>
  );
}

// Devices with no asset = not installed yet: each should have an installation task.
function NotInstalled({ org, devices, onCreate }: { org: string; devices: Device[]; onCreate: (d: Device) => void }) {
  const counts = useQuery({ queryKey: ["pm", org, "open-counts", "device"], queryFn: () => pmCall<{ counts: Record<string, number> }>("GET", `/api/orgs/${org}/pm/open-counts?kind=device`) }).data?.counts ?? {};
  const loose = devices.filter((d) => !d.asset_id).sort((a, b) => deviceName(a).localeCompare(deviceName(b)));
  const [showAll, setShowAll] = useState(false);
  const shown = showAll ? loose : loose.slice(0, 15);
  return (
    <section>
      <h2 className="mb-1 font-semibold">{t("pm.tab.notInstalled", { n: loose.length })}</h2>
      <p className="mb-3 text-sm text-muted-foreground">{t("pm.tab.notInstalledHelp")}</p>
      <ul className="divide-y rounded-lg border text-sm">
        {shown.map((d) => (
          <li key={d.id} className="flex items-center justify-between gap-2 px-3 py-1.5">
            <span>{deviceName(d)}</span>
            {counts[d.id] ? (
              <span className="text-xs text-emerald-700 dark:text-emerald-400">{t("pm.tab.hasOpen", { n: counts[d.id]! })}</span>
            ) : (
              <Button size="xs" variant="outline" onClick={() => onCreate(d)}>{t("pm.tab.createInstall")}</Button>
            )}
          </li>
        ))}
        {!loose.length && <li className="px-3 py-2 text-muted-foreground">{t("pm.tab.allInstalled")}</li>}
      </ul>
      {loose.length > 15 && (
        <button type="button" className="mt-2 text-xs text-primary hover:underline" onClick={() => setShowAll(!showAll)}>
          {showAll ? t("pm.tab.showLess") : t("pm.tab.showAll", { n: loose.length })}
        </button>
      )}
    </section>
  );
}

function NewTask({
  org,
  conns,
  initial,
  names,
  devices,
  assets,
  onDone,
}: {
  org: string;
  conns: { id: string; name: string }[];
  initial: { subject: string; description: string; links: Link[] };
  names: Record<PmLinkKind, Map<string, string>>;
  devices: Device[];
  assets: Asset[];
  onDone: () => void;
}) {
  const qc = useQueryClient();
  const [connectionId, setConnectionId] = useState(conns[0]?.id ?? "");
  const [projectId, setProjectId] = useState("");
  const [typeId, setTypeId] = useState("");
  const [subject, setSubject] = useState(initial.subject);
  const [description, setDescription] = useState(initial.description);
  const [links, setLinks] = useState<Link[]>(initial.links);
  const [result, setResult] = useState<{ ok: boolean; text: string; url?: string } | null>(null);
  const projects = useQuery({ queryKey: ["pm", org, "projects", connectionId], queryFn: () => pmCall<{ projects: { id: number; name: string }[] }>("GET", `/api/orgs/${org}/pm/connections/${connectionId}/projects`), enabled: !!connectionId });
  const types = useQuery({
    queryKey: ["pm", org, "types", connectionId, projectId],
    queryFn: () => pmCall<{ types: { id: number; name: string }[] }>("GET", `/api/orgs/${org}/pm/connections/${connectionId}/projects/${projectId}/types`),
    enabled: !!connectionId && !!projectId,
  });
  const create = useMutation({
    mutationFn: () =>
      pmCall<{ id: number; url: string }>("POST", `/api/orgs/${org}/pm/tasks`, {
        connectionId,
        projectId: Number(projectId),
        ...(typeId ? { typeId: Number(typeId) } : {}),
        subject,
        description,
        links,
        linkUrls: Object.fromEntries(links.map((l) => [`${l.kind}:${l.id}`, linkUrl(org, l)])),
      }),
    onSuccess: (r) => {
      setResult({ ok: true, text: t("pm.tab.created", { id: r.id }), url: r.url });
      setTimeout(() => void qc.invalidateQueries({ queryKey: ["pm", org] }), 2500);
    },
    onError: (e) => setResult({ ok: false, text: (e as Error).message }),
  });
  const addable = [
    ...devices.filter((d) => !links.some((l) => l.id === d.id)).map((d) => ({ kind: "device" as const, id: d.id, label: `${t("pm.kind.device")}: ${deviceName(d)}` })),
    ...assets.filter((a) => !links.some((l) => l.id === a.id)).map((a) => ({ kind: "asset" as const, id: a.id, label: `${t("pm.kind.asset")}: ${a.asset_name}` })),
  ].sort((a, b) => a.label.localeCompare(b.label));

  return (
    <div className="mb-4 space-y-2 rounded-xl border bg-card p-4 text-sm">
      <h3 className="font-semibold">{t("pm.tab.newTitle")}</h3>
      <p className="text-xs text-muted-foreground">{t("pm.tab.newHelp")}</p>
      <div className="flex flex-wrap gap-2">
        {conns.length > 1 && (
          <select value={connectionId} onChange={(e) => (setConnectionId(e.target.value), setProjectId(""))} className={input}>
            {conns.map((c) => (
              <option key={c.id} value={c.id}>{c.name}</option>
            ))}
          </select>
        )}
        <select required value={projectId} onChange={(e) => (setProjectId(e.target.value), setTypeId(""))} className={`${input} min-w-56`}>
          <option value="">{projects.isPending ? t("common.loading") : t("pm.tab.pickProject")}</option>
          {projects.data?.projects.map((p) => (
            <option key={p.id} value={p.id}>{p.name}</option>
          ))}
        </select>
        <select value={typeId} onChange={(e) => setTypeId(e.target.value)} className={input} disabled={!projectId}>
          <option value="">{types.isFetching ? t("common.loading") : t("pm.tab.defaultType")}</option>
          {types.data?.types.map((ty) => (
            <option key={ty.id} value={ty.id}>{ty.name}</option>
          ))}
        </select>
      </div>
      <input required value={subject} onChange={(e) => setSubject(e.target.value)} placeholder={t("pm.tab.subject")} maxLength={255} className={`${input} w-full`} />
      <textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={3} placeholder={t("pm.tab.description")} className={`${input} w-full`} />
      <div className="flex flex-wrap items-center gap-1">
        {links.map((l) => (
          <span key={l.id} className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs">
            {t(`pm.kind.${l.kind}`)}: {names[l.kind].get(l.id) ?? l.id.slice(-8)}
            <button type="button" aria-label={t("common.remove")} onClick={() => setLinks(links.filter((x) => x.id !== l.id))}>×</button>
          </span>
        ))}
        <select value="" onChange={(e) => {
          const pick = addable.find((x) => `${x.kind}:${x.id}` === e.target.value);
          if (pick) setLinks([...links, { kind: pick.kind, id: pick.id }]);
        }} className={`${input} text-xs`}>
          <option value="">{t("pm.tab.addLink")}</option>
          {addable.map((x) => (
            <option key={`${x.kind}:${x.id}`} value={`${x.kind}:${x.id}`}>{x.label}</option>
          ))}
        </select>
      </div>
      <div className="flex items-center gap-2">
        <Button size="sm" disabled={!projectId || !subject.trim() || create.isPending} onClick={() => create.mutate()}>{t("pm.tab.create")}</Button>
        <Button size="sm" variant="outline" onClick={onDone}>{t("common.cancel")}</Button>
        {result && (
          <span className={cn("text-xs", result.ok ? "text-emerald-700 dark:text-emerald-400" : "text-destructive")}>
            {result.text}{" "}
            {result.url && <a href={result.url} target="_blank" rel="noreferrer" className="underline">{t("pm.tab.openInOp")}</a>}
          </span>
        )}
      </div>
    </div>
  );
}

// Where a link points in zc8 (written next to its token in OpenProject, so people can click through).
const linkUrl = (org: string, l: Link) => `${window.location.origin}/${org}/devices?tab=${l.kind === "asset" ? "assets" : l.kind === "sensor" ? "sensors" : "devices"}&q=${l.id}`;
