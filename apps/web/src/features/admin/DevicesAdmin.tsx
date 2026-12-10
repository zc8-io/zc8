import { useState, type ReactNode } from "react";
import { DATA_CLASS_CODES } from "@zc8/types";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import type { Provisioning } from "./use-provisioning";
import {
  adminCall,
  modelSensorsQuery,
  orgDevicesQuery,
  VISIBILITY_LABEL,
  type OrgAdmin,
  type OrgDevices,
  type Visibility,
} from "@/lib/admin-api";
import { t } from "@/i18n";

// Admin console part 2: devices (ownership, visibility, enable, NATS credential) and device groups
// (team-owned sets of devices with per-sensor-type visibility). apps/api/src/routes/admin-devices.ts.

const VIS: Visibility[] = ["team", "org", "public"];
const input = "rounded border bg-background px-2 py-1.5 text-sm";

function Section({ title, children, aside }: { title: string; children: ReactNode; aside?: ReactNode }) {
  return (
    <section className="mb-6 rounded-xl border bg-card p-4 shadow-xs">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold">{title}</h2>
        {aside}
      </div>
      {children}
    </section>
  );
}

function useDevicesAdmin(org: string) {
  const query = useQuery(orgDevicesQuery(org));
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const run = useMutation({
    mutationFn: (fn: () => Promise<unknown>) => fn(),
    onMutate: () => setError(null),
    onError: (e) => setError(e instanceof Error ? e.message : String(e)),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["org-admin", org] }),
  });
  return { query, error, run, act: (fn: () => Promise<unknown>) => run.mutate(fn) };
}

const deviceLabel = (d: OrgDevices["devices"][number]) =>
  `${d.device_model.toUpperCase()} · ${d.serial_number ?? d.dev_eui ?? d.mac_address ?? d.id.slice(0, 8)}`;

// Provisioning for the Devices app's Devices table (features/registry/DevicesTab.tsx): one device
// list, with these columns added for org owners/admins -- team, visibility, enabled, NATS credential.
// State lives in ./use-provisioning.ts.
export function ProvisioningHeaders() {
  return (
    <>
      <th className="p-2">{t("admin.members.team")}</th>
      <th className="p-2">{t("prov.visibility")}</th>
      <th className="p-2">{t("prov.enabled")}</th>
      <th className="p-2">{t("prov.credential")}</th>
    </>
  );
}

export function ProvisioningBanner({ p }: { p: Provisioning }) {
  return (
    <>
      {p.error && <div className="mb-3 rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive">{p.error}</div>}
      {p.token && (
        <div className="mb-4 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-sm">
          <p className="mb-1 font-medium">{t("prov.tokenOnce", { device: p.token.device })}</p>
          <code className="block break-all rounded bg-background p-2 text-xs">{p.token.token}</code>
          <div className="mt-2 flex gap-2">
            <Button size="sm" variant="outline" onClick={() => void navigator.clipboard.writeText(p.token!.token)}>{t("common.copy")}</Button>
            <Button size="sm" variant="ghost" onClick={() => p.setToken(null)}>{t("common.close")}</Button>
          </div>
        </div>
      )}
    </>
  );
}

export function ProvisioningCells({ p, id }: { p: Provisioning; id: string }) {
  const d = p.byId.get(id);
  const busy = p.run.isPending;
  if (!d) return <td className="p-2 text-xs text-muted-foreground" colSpan={4}>…</td>;
  const act = (fn: () => Promise<unknown>) => p.run.mutate(fn);
  return (
    <>
      <td className="p-2">
        <select value={d.team_id ?? ""} disabled={busy} aria-label={t("admin.members.team")} onChange={(e) => act(() => adminCall("PATCH", `${p.base}/${d.id}`, { team_id: e.target.value || null }))} className={input}>
          <option value="">{t("visibility.org")}</option>
          {(p.data?.teams ?? []).map((tm) => (
            <option key={tm.id} value={tm.id}>{tm.name}</option>
          ))}
        </select>
      </td>
      <td className="p-2">
        <select value={d.visibility} disabled={busy} aria-label={t("prov.visibility")} onChange={(e) => act(() => adminCall("PATCH", `${p.base}/${d.id}`, { visibility: e.target.value }))} className={input}>
          {VIS.map((v) => (
            <option key={v} value={v}>{VISIBILITY_LABEL[v]}</option>
          ))}
        </select>
        {/* D43: restricted to a team that no longer exists (or never set) -- only org owners/admins see it. */}
        {d.visibility === "team" && !d.team_id && <p className="mt-1 max-w-48 text-[11px] text-amber-700 dark:text-amber-300">{t("prov.orphanRestricted")}</p>}
        {/* D79: the kind of data -- the model's unless this device differs (e.g. a sensor on a test bench) */}
        <select
          value={d.data_class ?? ""}
          disabled={busy}
          title={t("prov.dataClassHelp")}
          aria-label={t("catalog.dataClass")}
          onChange={(e) => act(() => adminCall("PATCH", `${p.base}/${d.id}`, { data_class: e.target.value || null }))}
          className={`${input} mt-1 h-7 py-0 text-xs`}
        >
          <option value="">{t("prov.dataClassModel", { cls: t(`influx.class.${p.data?.models.find((m) => m.code === d.device_model)?.data_class ?? "iot"}`) })}</option>
          {DATA_CLASS_CODES.map((c) => (
            <option key={c} value={c}>{t(`influx.class.${c}`)}</option>
          ))}
        </select>
      </td>
      <td className="p-2">
        <input type="checkbox" checked={d.allow} disabled={busy} aria-label={t("prov.enabled")} onChange={() => act(() => adminCall("PATCH", `${p.base}/${d.id}`, { allow: !d.allow }))} />
      </td>
      <td className="p-2 text-xs">
        <span className={d.credential === "active" ? "text-emerald-600 dark:text-emerald-400" : "text-muted-foreground"}>
          {{ none: t("prov.cred.none"), active: t("prov.cred.active"), revoked: t("prov.cred.revoked") }[d.credential]}
        </span>
        <div className="mt-1 flex gap-1">
          <Button
            size="xs"
            variant="outline"
            disabled={busy}
            onClick={() => {
              if (d.credential === "active" && !confirm(t("prov.rotateConfirm"))) return;
              p.run.mutate(async () => {
                const res = (await adminCall("POST", `${p.base}/${d.id}/credential`)) as { token: string };
                p.setToken({ device: deviceLabel(d), token: res.token });
              });
            }}
          >
            {d.credential === "none" ? t("prov.issue") : t("prov.rotate")}
          </Button>
          {d.credential === "active" && (
            <Button size="xs" variant="ghost" disabled={busy} onClick={() => act(() => adminCall("DELETE", `${p.base}/${d.id}/credential`))}>
              {t("prov.revoke")}
            </Button>
          )}
        </div>
      </td>
    </>
  );
}

export function GroupsTab({ org, overview }: { org: string; overview: OrgAdmin }) {
  const { query, error, run, act } = useDevicesAdmin(org);
  const [form, setForm] = useState({ name: "", team_id: "", visibility: "team" as Visibility });
  const base = `/api/orgs/${org}/device-groups`;

  if (query.isPending) return <p className="text-sm text-muted-foreground">{t("prov.loadingGroups")}</p>;
  if (query.isError || !query.data) return <p className="text-sm text-destructive">{query.error?.message}</p>;
  const data = query.data;
  const limitReached = overview.plan.maxDeviceGroups >= 0 && data.groups.length >= overview.plan.maxDeviceGroups;
  const busy = run.isPending;

  return (
    <>
      {error && <div className="mb-4 rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</div>}
      <Section title={t("prov.newGroup")}>
        <p className="mb-3 text-sm text-muted-foreground">
          {t("prov.groupHelp")}
        </p>
        <form
          className="flex flex-wrap gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            act(() => adminCall("POST", base, form));
            setForm({ ...form, name: "" });
          }}
        >
          <input required placeholder={t("prov.groupName")} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} className={`${input} min-w-56 flex-1`} />
          <select required value={form.team_id} onChange={(e) => setForm({ ...form, team_id: e.target.value })} className={input} aria-label={t("prov.ownerTeam")}>
            <option value="">{t("prov.ownerTeamPlaceholder")}</option>
            {data.teams.map((tm) => (
              <option key={tm.id} value={tm.id}>{tm.name}</option>
            ))}
          </select>
          <select value={form.visibility} onChange={(e) => setForm({ ...form, visibility: e.target.value as Visibility })} className={input} aria-label={t("prov.visibility")}>
            {VIS.map((v) => (
              <option key={v} value={v}>{VISIBILITY_LABEL[v]}</option>
            ))}
          </select>
          <Button type="submit" size="sm" disabled={busy || limitReached}>{t("prov.createGroup")}</Button>
        </form>
        {limitReached && <p className="mt-2 text-xs text-muted-foreground">{t("prov.groupLimit", { max: overview.plan.maxDeviceGroups })}</p>}
      </Section>

      {data.groups.length === 0 && <p className="text-sm text-muted-foreground">{t("prov.noGroups")}</p>}
      {data.groups.map((g) => (
        <GroupCard key={g.id} group={g} data={data} base={base} busy={busy} act={act} />
      ))}
    </>
  );
}

function GroupCard({
  group: g,
  data,
  base,
  busy,
  act,
}: {
  group: OrgDevices["groups"][number];
  data: OrgDevices;
  base: string;
  busy: boolean;
  act: (fn: () => Promise<unknown>) => void;
}) {
  const members = data.devices.filter((d) => g.devices.includes(d.id));
  const candidates = data.devices.filter((d) => !g.devices.includes(d.id));
  // Sensor types the group's devices can emit, from the catalog -- what can be exposed.
  const models = [...new Set(members.map((d) => d.device_model))];
  const team = data.teams.find((tm) => tm.id === g.team_id);

  return (
    <Section
      title={`${g.name} · ${team?.name ?? "?"}`}
      aside={
        <div className="flex items-center gap-2">
          <select
            value={g.visibility}
            disabled={busy}
            aria-label={t("prov.groupVisibility")}
            onChange={(e) => act(() => adminCall("PATCH", `${base}/${g.id}`, { visibility: e.target.value }))}
            className={input}
          >
            {VIS.map((v) => (
              <option key={v} value={v}>{VISIBILITY_LABEL[v]}</option>
            ))}
          </select>
          <Button size="sm" variant="destructive" disabled={busy} onClick={() => confirm(t("prov.deleteGroupConfirm", { name: g.name })) && act(() => adminCall("DELETE", `${base}/${g.id}`))}>
            {t("common.delete")}
          </Button>
        </div>
      }
    >
      <h3 className="mb-2 text-xs font-semibold uppercase text-muted-foreground">{t("devices.tabs.devices")} ({members.length})</h3>
      <ul className="mb-3 divide-y text-sm">
        {members.map((d) => (
          <li key={d.id} className="flex items-center justify-between py-1.5">
            <span>{deviceLabel(d)}</span>
            <Button size="xs" variant="ghost" disabled={busy} onClick={() => act(() => adminCall("DELETE", `${base}/${g.id}/devices/${d.id}`))}>
              {t("common.remove")}
            </Button>
          </li>
        ))}
      </ul>
      {candidates.length > 0 && (
        <select
          value=""
          disabled={busy}
          aria-label={t("prov.addDeviceTo", { name: g.name })}
          onChange={(e) => e.target.value && act(() => adminCall("PUT", `${base}/${g.id}/devices/${e.target.value}`))}
          className={`${input} mb-4`}
        >
          <option value="">{t("prov.addDevice")}</option>
          {candidates.map((d) => (
            <option key={d.id} value={d.id}>{deviceLabel(d)}</option>
          ))}
        </select>
      )}

      <h3 className="mb-2 text-xs font-semibold uppercase text-muted-foreground">{t("prov.exposedTypes")}</h3>
      <SensorTypes group={g} models={models} base={base} busy={busy} act={act} />
    </Section>
  );
}

export function SensorTypes({
  group: g,
  models,
  base,
  busy,
  act,
}: {
  group: OrgDevices["groups"][number];
  models: string[];
  base: string;
  busy: boolean;
  act: (fn: () => Promise<unknown>) => void;
}) {
  // One catalog query per model in the group (each cached 5 min); union of their sensor types.
  const perModel = useQueries({ queries: models.map((m) => modelSensorsQuery(m)) });
  const available = [...new Set(perModel.flatMap((q) => q.data ?? []).map((s) => s.sensor_type))].sort();
  const exposed = new Map(g.sensorTypes.map((s) => [s.sensor_type, s.visibility]));

  if (models.length === 0) return <p className="text-sm text-muted-foreground">{t("prov.addDevicesFirst")}</p>;
  return (
    <div className="flex flex-wrap gap-2 text-sm">
      {available.map((st) => {
        const vis = exposed.get(st);
        return (
          <div key={st} className="flex items-center gap-1 rounded border px-2 py-1">
            <span className={vis ? "font-medium" : "text-muted-foreground"}>{st}</span>
            <select
              value={vis ?? ""}
              disabled={busy}
              aria-label={t("prov.visibilityOf", { type: st })}
              onChange={(e) =>
                act(() =>
                  e.target.value
                    ? adminCall("PUT", `${base}/${g.id}/sensor-types/${encodeURIComponent(st)}`, { visibility: e.target.value })
                    : adminCall("DELETE", `${base}/${g.id}/sensor-types/${encodeURIComponent(st)}`),
                )
              }
              className="rounded bg-transparent text-xs"
            >
              <option value="">—</option>
              {VIS.map((v) => (
                <option key={v} value={v}>{VISIBILITY_LABEL[v]}</option>
              ))}
            </select>
          </div>
        );
      })}
    </div>
  );
}
