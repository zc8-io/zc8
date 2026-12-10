import { useMemo, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { orgDevicesQuery, VISIBILITY_LABEL, type Visibility } from "@/lib/admin-api";
import { groupsCall, groupsQuery, type Group, type GroupKind } from "@/lib/groups";
import { registryFetch } from "@/features/registry/api";
import type { Asset, Device, Sensor } from "@/features/registry/types";
import { SensorTypes } from "@/features/admin/DevicesAdmin";
import { cn } from "@/lib/utils";
import { t } from "@/i18n";

// Groups of devices, assets or sensors (DECISIONS.md D58; apps/api/src/routes/groups.ts). A group is
// owned by a team and is a tag: send a command to every device it reaches, filter the sensor map by
// it (and next: alerts, reports, common configuration). Owners/admins manage every group and decide
// whether team leads may manage their own team's.

type Kind = GroupKind;
type CommandsInfo = { devices: number; sendable: number; commands: { name: string; label: string; devices: number; params: unknown[] }[] };
type Action = { kind: "command"; command: string } | { kind: "rotation" } | { kind: "settings" };

const KINDS: Kind[] = ["device", "asset", "sensor"];
const VIS: Visibility[] = ["team", "org", "public"];
const input = "rounded border bg-background px-2 py-1.5 text-sm";
const call = groupsCall;
const NONE: never[] = [];

const deviceName = (d: Device) => `${d.device_model} · ${d.serial_number || d.dev_eui || d.gateway_id || d.id.slice(-6)}`;

function Card({ title, aside, children }: { title: ReactNode; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className="mb-4 rounded-xl border bg-card p-4 shadow-xs">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold">{title}</h2>
        {aside}
      </div>
      {children}
    </section>
  );
}

export function GroupsTab({ org }: { org: string }) {
  const qc = useQueryClient();
  const q = useQuery(groupsQuery(org));
  const devices = useQuery({ queryKey: ["registry", "devices"], queryFn: () => registryFetch<Device[]>("/devices") }).data ?? (NONE as Device[]);
  const assets = useQuery({ queryKey: ["registry", "assets"], queryFn: () => registryFetch<Asset[]>("/assets") }).data ?? (NONE as Asset[]);
  const sensors = useQuery({ queryKey: ["registry", "sensors"], queryFn: () => registryFetch<Sensor[]>("/sensors") }).data ?? (NONE as Sensor[]);
  const [kind, setKind] = useState<Kind>("device");
  const [form, setForm] = useState({ name: "", teamId: "", visibility: "team" as Visibility });
  const [error, setError] = useState<string | null>(null);
  const run = useMutation({
    mutationFn: (fn: () => Promise<unknown>) => fn(),
    onMutate: () => setError(null),
    onError: (e) => setError(e instanceof Error ? e.message : String(e)),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ["groups", org] });
      void qc.invalidateQueries({ queryKey: ["org-admin", org] });
    },
  });
  const act = (fn: () => Promise<unknown>) => run.mutate(fn);

  const labels = useMemo(() => {
    const devName = new Map(devices.map((d) => [d.id, deviceName(d)]));
    return {
      device: devName,
      asset: new Map(assets.map((a) => [a.id, a.asset_name])),
      sensor: new Map(sensors.map((s) => [s.id, `${s.sensor_name || s.sensor_type} · ${devName.get(s.device_id) ?? s.device_id.slice(-6)}`])),
    };
  }, [devices, assets, sensors]);

  if (q.isPending) return <p className="text-sm text-muted-foreground">{t("common.loading")}</p>;
  if (!q.data) return <p className="text-sm text-destructive">{(q.error as Error)?.message}</p>;
  const d = q.data;
  const teamName = new Map(d.teams.map((tm) => [tm.id, tm.name]));
  const mine = d.groups.filter((g) => g.kind === kind);
  const busy = run.isPending;

  return (
    <>
      {error && <div className="mb-4 rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</div>}
      <nav className="mb-4 flex gap-1 rounded-lg border p-1 text-sm">
        {KINDS.map((k) => (
          <button key={k} type="button" onClick={() => setKind(k)} className={cn("flex-1 rounded-md px-3 py-1", k === kind ? "bg-primary text-primary-foreground" : "hover:bg-muted")}>
            {t(`groups.kind.${k}`)} ({d.groups.filter((g) => g.kind === k).length})
          </button>
        ))}
      </nav>

      {d.canAdmin && (
        <label className="mb-4 flex items-start gap-2 rounded-xl border bg-card p-3 text-sm">
          <input type="checkbox" className="mt-0.5" checked={d.settings.managers === "leads"} disabled={busy} onChange={(e) => act(() => call("PUT", `/api/orgs/${org}/groups/settings`, { managers: e.target.checked ? "leads" : "admins" }))} />
          <span>
            <span className="font-medium">{t("groups.leadsManage")}</span>
            <span className="block text-xs text-muted-foreground">{t("groups.leadsManageHelp")}</span>
          </span>
        </label>
      )}

      {d.manageTeams.length > 0 && (
        <Card title={t(`groups.new.${kind}`)}>
          <p className="mb-3 text-sm text-muted-foreground">{t(`groups.help.${kind}`)}</p>
          <form
            className="flex flex-wrap gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              act(() => call("POST", `/api/orgs/${org}/groups`, { kind, ...form }));
              setForm({ ...form, name: "" });
            }}
          >
            <input required placeholder={t("prov.groupName")} value={form.name} maxLength={120} onChange={(e) => setForm({ ...form, name: e.target.value })} className={`${input} min-w-56 flex-1`} />
            <select required value={form.teamId} onChange={(e) => setForm({ ...form, teamId: e.target.value })} className={input} aria-label={t("prov.ownerTeam")}>
              <option value="">{t("prov.ownerTeamPlaceholder")}</option>
              {d.manageTeams.map((id) => (
                <option key={id} value={id}>{teamName.get(id) ?? id}</option>
              ))}
            </select>
            <select value={form.visibility} onChange={(e) => setForm({ ...form, visibility: e.target.value as Visibility })} className={input} aria-label={t("prov.visibility")}>
              {VIS.map((v) => (
                <option key={v} value={v}>{VISIBILITY_LABEL[v]}</option>
              ))}
            </select>
            <Button type="submit" size="sm" disabled={busy}>{t("prov.createGroup")}</Button>
          </form>
        </Card>
      )}

      {!mine.length && <p className="text-sm text-muted-foreground">{t(`groups.none.${kind}`)}</p>}
      {mine.map((g) => {
        const names = labels[g.kind];
        const candidates = [...names.entries()].filter(([id]) => !g.members.includes(id)).sort((a, b) => a[1].localeCompare(b[1]));
        return (
          <Card
            key={g.id}
            title={
              <>
                {g.name} <span className="font-normal text-muted-foreground">· {teamName.get(g.teamId) ?? "?"}</span>
              </>
            }
            aside={
              g.canManage && (
                <div className="flex items-center gap-2">
                  <select value={g.visibility} disabled={busy} aria-label={t("prov.groupVisibility")} onChange={(e) => act(() => call("PATCH", `/api/orgs/${org}/groups/${g.id}`, { visibility: e.target.value }))} className={input}>
                    {VIS.map((v) => (
                      <option key={v} value={v}>{VISIBILITY_LABEL[v]}</option>
                    ))}
                  </select>
                  <Button size="sm" variant="destructive" disabled={busy} onClick={() => confirm(t("prov.deleteGroupConfirm", { name: g.name })) && act(() => call("DELETE", `/api/orgs/${org}/groups/${g.id}`))}>
                    {t("common.delete")}
                  </Button>
                </div>
              )
            }
          >
            <h3 className="mb-2 text-xs font-semibold uppercase text-muted-foreground">
              {t(`groups.kind.${g.kind}`)} ({g.members.length})
            </h3>
            <ul className="mb-3 divide-y text-sm">
              {g.members.map((id) => (
                <li key={id} className="flex items-center justify-between py-1.5">
                  <span>{names.get(id) ?? id.slice(-8)}</span>
                  {g.canManage && (
                    <Button size="xs" variant="ghost" disabled={busy} onClick={() => act(() => call("DELETE", `/api/orgs/${org}/groups/${g.id}/members/${id}`))}>
                      {t("common.remove")}
                    </Button>
                  )}
                </li>
              ))}
            </ul>
            {g.canManage && candidates.length > 0 && (
              <select value="" disabled={busy} aria-label={t("prov.addDeviceTo", { name: g.name })} onChange={(e) => e.target.value && act(() => call("PUT", `/api/orgs/${org}/groups/${g.id}/members/${e.target.value}`))} className={`${input} mb-4 w-full`}>
                <option value="">{t(`groups.add.${g.kind}`)}</option>
                {candidates.map(([id, name]) => (
                  <option key={id} value={id}>{name}</option>
                ))}
              </select>
            )}
            {g.members.length > 0 && (
              <div className="flex flex-wrap items-start gap-2">
                <GroupCommands org={org} group={g} />
                <GroupConfig org={org} group={g} />
              </div>
            )}
            {g.kind === "device" && d.canAdmin && <Exposure org={org} groupId={g.id} />}
          </Card>
        );
      })}
    </>
  );
}

// Device groups' per-sensor-type public exposure (D6) -- owners/admins, through the device-groups admin routes.
function Exposure({ org, groupId }: { org: string; groupId: string }) {
  const qc = useQueryClient();
  const q = useQuery(orgDevicesQuery(org));
  const run = useMutation({ mutationFn: (fn: () => Promise<unknown>) => fn(), onSettled: () => qc.invalidateQueries({ queryKey: ["org-admin", org] }) });
  const g = q.data?.groups.find((x) => x.id === groupId);
  if (!q.data || !g) return null;
  const models = [...new Set(q.data.devices.filter((dv) => g.devices.includes(dv.id)).map((dv) => dv.device_model))];
  return (
    <>
      <h3 className="mt-4 mb-2 text-xs font-semibold uppercase text-muted-foreground">{t("prov.exposedTypes")}</h3>
      <SensorTypes group={g} models={models} base={`/api/orgs/${org}/device-groups`} busy={run.isPending} act={(fn) => run.mutate(fn)} />
    </>
  );
}

// Send one command (or a measurement rotation / the desired settings) to every device the group
// reaches -- one job per device in the D33 engine, so each is confirmed against its next uplink.
function GroupCommands({ org, group }: { org: string; group: Group }) {
  const [open, setOpen] = useState(false);
  const [choice, setChoice] = useState("");
  const [result, setResult] = useState<string | null>(null);
  const info = useQuery({ queryKey: ["group-commands", org, group.id, group.members.length], queryFn: () => call<CommandsInfo>("GET", `/api/orgs/${org}/groups/${group.id}/commands`), enabled: open });
  const send = useMutation({
    mutationFn: (action: Action) => call<{ sent: number; results: { ok: boolean; error?: string }[] }>("POST", `/api/orgs/${org}/groups/${group.id}/commands`, { action }),
    onMutate: () => setResult(null),
    onSuccess: (r) => {
      const failed = r.results.filter((x) => !x.ok);
      const reasons = [...new Set(failed.map((x) => x.error ?? "?"))].join("; ");
      setResult(t("groups.cmd.result", { sent: r.sent, total: r.results.length }) + (failed.length ? ` — ${reasons}` : ""));
    },
    onError: (e) => setResult((e as Error).message),
  });
  if (!open)
    return (
      <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
        {t("groups.cmd.open")}
      </Button>
    );
  const data = info.data;
  // Commands with parameters need the per-device form; a group sends the ones without.
  const simple = data?.commands.filter((c) => !c.params.length) ?? [];
  const action = (): Action | null => (choice === "rotation" ? { kind: "rotation" } : choice === "settings" ? { kind: "settings" } : choice ? { kind: "command", command: choice } : null);
  return (
    <div className="mt-2 rounded-lg border p-3 text-sm">
      <h3 className="mb-2 text-xs font-semibold uppercase text-muted-foreground">{t("groups.cmd.title")}</h3>
      {!data && <p className="text-muted-foreground">{info.error ? (info.error as Error).message : t("common.loading")}</p>}
      {data && (
        <>
          <p className="mb-2 text-xs text-muted-foreground">{t("groups.cmd.reach", { n: data.devices, s: data.sendable })}</p>
          <div className="flex flex-wrap gap-2">
            <select value={choice} onChange={(e) => setChoice(e.target.value)} className={`${input} min-w-64 flex-1`}>
              <option value="">{t("groups.cmd.pick")}</option>
              {simple.map((c) => (
                <option key={c.name} value={c.name}>
                  {t("groups.cmd.option", { label: c.label, n: c.devices })}
                </option>
              ))}
              <option value="rotation">{t("groups.cmd.rotation")}</option>
              <option value="settings">{t("groups.cmd.settings")}</option>
            </select>
            <Button size="sm" disabled={!choice || send.isPending || !data.sendable} onClick={() => {
              const a = action();
              if (a && confirm(t("groups.cmd.confirm", { n: data.sendable }))) send.mutate(a);
            }}>
              {t("groups.cmd.send")}
            </Button>
          </div>
          <p className="mt-2 text-xs text-muted-foreground">{t("groups.cmd.help")}</p>
          {result && <p className="mt-2 text-xs">{result}</p>}
        </>
      )}
    </div>
  );
}

type ConfigsInfo = { models: { model: string; settings: boolean; measurements: boolean; devices: { id: string; label: string; settings: { desired: number; applied: number } | null; measurements: { desired: number; applied: number } | null }[] }[] };

// One configuration for many devices (D58): copy a device's desired settings or measurement selection
// (edited in its own panel) to every device of the same model in the group, optionally sending it now.
function GroupConfig({ org, group }: { org: string; group: Group }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<"settings" | "measurements">("settings");
  const [from, setFrom] = useState("");
  const [apply, setApply] = useState(true);
  const [result, setResult] = useState<string | null>(null);
  const info = useQuery({ queryKey: ["group-configs", org, group.id, group.members.length], queryFn: () => call<ConfigsInfo>("GET", `/api/orgs/${org}/groups/${group.id}/configs`), enabled: open });
  const copy = useMutation({
    mutationFn: () => call<{ model: string; updated: number; results: { ok: boolean; error?: string }[] }>("POST", `/api/orgs/${org}/groups/${group.id}/configs/copy`, { from, kind, apply }),
    onMutate: () => setResult(null),
    onSuccess: (r) => {
      const failed = r.results.filter((x) => !x.ok);
      setResult(t("groups.cfg.result", { n: r.updated, total: r.results.length, model: r.model }) + (failed.length ? ` — ${[...new Set(failed.map((x) => x.error ?? "?"))].join("; ")}` : ""));
      void qc.invalidateQueries({ queryKey: ["group-configs", org, group.id] });
    },
    onError: (e) => setResult((e as Error).message),
  });
  if (!open)
    return (
      <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
        {t("groups.cfg.open")}
      </Button>
    );
  const models = info.data?.models ?? [];
  const sources = models.flatMap((m) => (m[kind] ? m.devices.filter((d) => d[kind]).map((d) => ({ ...d, model: m.model, peers: m.devices.length })) : []));
  const src = sources.find((d) => d.id === from);
  return (
    <div className="mt-2 w-full rounded-lg border p-3 text-sm">
      <h3 className="mb-2 text-xs font-semibold uppercase text-muted-foreground">{t("groups.cfg.title")}</h3>
      {!info.data && <p className="text-muted-foreground">{info.error ? (info.error as Error).message : t("common.loading")}</p>}
      {info.data && !models.length && <p className="text-muted-foreground">{t("groups.cfg.nothing")}</p>}
      {models.length > 0 && (
        <>
          <div className="mb-2 flex flex-wrap gap-2">
            <select value={kind} onChange={(e) => (setKind(e.target.value as "settings" | "measurements"), setFrom(""))} className={input}>
              <option value="settings">{t("groups.cfg.settings")}</option>
              <option value="measurements">{t("groups.cfg.measurements")}</option>
            </select>
            <select value={from} onChange={(e) => setFrom(e.target.value)} className={`${input} min-w-64 flex-1`}>
              <option value="">{sources.length ? t("groups.cfg.pickSource") : t("groups.cfg.noSource")}</option>
              {sources.map((d) => (
                <option key={d.id} value={d.id}>{d.label}</option>
              ))}
            </select>
          </div>
          <label className="mb-2 flex items-center gap-2 text-xs">
            <input type="checkbox" checked={apply} onChange={(e) => setApply(e.target.checked)} />
            {kind === "settings" ? t("groups.cfg.applySettings") : t("groups.cfg.applyRotation")}
          </label>
          <Button size="sm" disabled={!src || copy.isPending} onClick={() => src && confirm(t("groups.cfg.confirm", { n: src.peers, model: src.model })) && copy.mutate()}>
            {src ? t("groups.cfg.copy", { n: src.peers, model: src.model }) : t("groups.cfg.copyIdle")}
          </Button>
          <p className="mt-2 text-xs text-muted-foreground">{t("groups.cfg.help")}</p>
          {result && <p className="mt-2 text-xs">{result}</p>}
          <ul className="mt-3 divide-y text-xs">
            {models.flatMap((m) =>
              m.devices.map((d) => {
                const c = d[kind];
                return (
                  <li key={`${m.model}-${d.id}`} className="flex justify-between py-1">
                    <span>{d.label}</span>
                    <span className={c && c.applied >= c.desired ? "text-emerald-700 dark:text-emerald-400" : "text-muted-foreground"}>
                      {!c ? t("groups.cfg.none") : c.applied >= c.desired ? t("groups.cfg.inSync", { v: c.desired }) : t("groups.cfg.pending", { v: c.desired, a: c.applied })}
                    </span>
                  </li>
                );
              }),
            )}
          </ul>
        </>
      )}
    </div>
  );
}
