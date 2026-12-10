import { Fragment, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useRouterState } from "@tanstack/react-router";
import { meContextQuery } from "@/lib/me-context";
import { Button } from "@/components/ui/button";
import { registryFetch } from "./api";
import { useNow } from "@/features/can2/use-now";
import { activityQuery, deviceSeen } from "./activity";
import { useSort } from "./use-sort";
import { SeenCell, SortTh } from "./table-parts";
import { builtInSensorsFor } from "./builtInSensors";
import { useBulkSelection, bulkDelete } from "./useBulkSelection";
import type { Asset, Device, Sensor } from "./types";
import type { Status } from "./RegistryPage";
import { t } from "@/i18n";
import { ProvisioningBanner, ProvisioningCells, ProvisioningHeaders } from "@/features/admin/DevicesAdmin";
import { NewDevice, type CatalogModel } from "@/features/devices/NewDevice";
import { DeviceCommandsSection } from "@/features/devices/DeviceCommands";
import { useProvisioning } from "@/features/admin/use-provisioning";
import { DeviceInstallation } from "./Installations";

interface Props {
  org: string;
  canAdmin: boolean;
  devices: Device[];
  assets: Asset[];
  sensors: Sensor[];
  reload: () => Promise<void>;
  setStatus: (s: Status) => void;
}

// teamId/restricted (D43): any member creates org devices; giving one to a team, or restricting it
// to that team, needs membership of the team (the API checks; org owners/admins may do anything).
type FormState = {
  id: string; model: string; type: "lorawan" | "ip"; serial: string; eui: string; mac: string; assetId: string; teamId: string; restricted: boolean; inv: string;
};
const emptyForm: FormState = { id: "", model: "", type: "lorawan", serial: "", eui: "", mac: "", assetId: "", teamId: "", restricted: false, inv: "" };

export function DevicesTab({ devices, assets, sensors, reload, setStatus, org, canAdmin }: Props) {
  // Org owners/admins also manage each device's team, visibility, enablement and NATS credential here.
  const prov = useProvisioning(org, canAdmin);
  const { data: me } = useQuery(meContextQuery);
  // Teams a device may be given to: the caller's own (any team for owners/admins).
  const myTeams = (me?.orgs.find((o) => o.slug === org)?.teams ?? []).filter((tm) => canAdmin || tm.isMember);
  // Opened as a team's view (?team=): a new device is that team's and only that team sees it (D43).
  const viewTeam = useRouterState({ select: (st) => (st.location.search as { team?: string }).team });
  const viewTeamId = myTeams.find((tm) => tm.slug === viewTeam)?.id ?? "";
  const blank: FormState = viewTeamId ? { ...emptyForm, teamId: viewTeamId, restricted: true } : emptyForm;
  const [form, setForm] = useState<FormState>(blank);
  const [creating, setCreating] = useState(false);
  const [commandsFor, setCommandsFor] = useState<string | null>(null);
  // The catalog (same query as New device): editing picks a model from it, the model sets the type.
  const catalog = useQuery({ queryKey: ["registry", "device-models"], queryFn: () => registryFetch<CatalogModel[]>("/device-models"), staleTime: 5 * 60_000 });
  const [filter, setFilter] = useState("");
  const [typeFilter, setTypeFilter] = useState("");
  // Built-in sensor checklist (create-only, keyed by index into builtInSensorsFor(model)) --
  // exclusive variants and defaultChecked:false lines start unchecked, same as registry.html.
  const [builtInChecks, setBuiltInChecks] = useState<Record<number, boolean>>({});
  // Existing sensors' allow toggle (edit-only), keyed by sensor id.
  const [existingAllow, setExistingAllow] = useState<Record<string, boolean>>({});
  const bulk = useBulkSelection();

  const assetById = useMemo(() => new Map(assets.map((a) => [a.id, a])), [assets]);
  const isEditing = Boolean(form.id);
  const builtIns = !isEditing ? builtInSensorsFor(form.model) : null;
  const editingSensors = isEditing ? sensors.filter((s) => s.device_id === form.id) : [];

  const filtered = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return devices.filter((d) => {
      if (typeFilter && d.device_type !== typeFilter) return false;
      if (!q) return true;
      const asset = d.asset_id ? assetById.get(d.asset_id) : undefined;
      const haystack = `${d.id} ${d.inventory_code ?? ""} ${d.device_model} ${d.dev_eui ?? ""} ${d.mac_address ?? ""} ${d.serial_number ?? ""} ${d.asset_id ?? ""} ${asset?.asset_name ?? ""} ${asset?.asset_slug ?? ""}`.toLowerCase();
      return haystack.includes(q);
    });
  }, [devices, assetById, filter, typeFilter]);

  const activity = useQuery(activityQuery).data;
  const now = useNow(30_000);
  const { sorted, sort, toggle } = useSort(filtered, {
    model: (d) => d.device_model,
    type: (d) => d.device_type,
    identity: (d) => d.dev_eui ?? d.gateway_id ?? d.mac_address,
    asset: (d) => (d.asset_id ? assetById.get(d.asset_id)?.asset_name : null),
    seen: (d) => deviceSeen(activity, d.id)?.t,
  });

  function startCreate() {
    setForm(blank);
    setBuiltInChecks({});
    setExistingAllow({});
  }

  function startEdit(d: Device) {
    setCreating(false);
    setForm({ id: d.id, model: d.device_model, type: d.device_type, serial: d.serial_number ?? "", eui: d.dev_eui ?? "", mac: d.mac_address ?? "", assetId: d.asset_id ?? "", teamId: d.team_id ?? "", restricted: d.visibility === "team", inv: d.inventory_code ?? "" });
    const existing = sensors.filter((s) => s.device_id === d.id);
    setExistingAllow(Object.fromEntries(existing.map((s) => [s.id, s.allow])));
    setBuiltInChecks({});
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const model = form.model.trim();
    const body = {
      device_model: model,
      device_type: form.type,
      serial_number: form.serial.trim() || null,
      dev_eui: form.eui.trim() || null,
      mac_address: form.mac.trim() || null,
      // the asset (installation) changes in the Installation panel below, which records who and why (D86)
      // Sent only when they change, so editing other fields never trips the team rules.
      ...(!form.id || form.teamId !== (devices.find((d) => d.id === form.id)?.team_id ?? "") ? { team_id: form.teamId || null } : {}),
      ...(!form.id || form.restricted !== (devices.find((d) => d.id === form.id)?.visibility === "team") ? { visibility: form.restricted && form.teamId ? "team" : "org" } : {}),
    };
    try {
      if (form.id) {
        await registryFetch(`/devices/${form.id}`, { method: "PATCH", body: JSON.stringify(body) });
        // D81: the inventory number (links or creates its Inventory item)
        if (form.inv.trim() !== (devices.find((d) => d.id === form.id)?.inventory_code ?? "")) {
          await registryFetch(`/devices/${form.id}/inventory`, { method: "PUT", body: JSON.stringify({ code: form.inv.trim() || null }) });
        }
        let changed = 0;
        let failed = 0;
        for (const s of editingSensors) {
          const checked = existingAllow[s.id];
          if (checked === undefined || checked === s.allow) continue;
          try {
            await registryFetch(`/sensors/${s.id}`, { method: "PATCH", body: JSON.stringify({ allow: checked }) });
            changed++;
          } catch {
            failed++;
          }
        }
        setStatus({ message: `${t("registry.deviceUpdated")}${changed ? ` ${t("registry.sensorsUpdated", { n: changed })}` : ""}${failed ? ` ${t("registry.sensorUpdatesFailed", { n: failed })}` : ""}`, kind: "ok" });
      } else {
        const created = await registryFetch<Device>("/devices", { method: "POST", body: JSON.stringify(body) });
        if (form.inv.trim()) await registryFetch(`/devices/${created.id}/inventory`, { method: "PUT", body: JSON.stringify({ code: form.inv.trim() }) });
        let createdCount = 0;
        let failedCount = 0;
        const bis = builtInSensorsFor(model);
        if (bis) {
          for (const [idxStr, checked] of Object.entries(builtInChecks)) {
            if (!checked) continue;
            const s = bis[Number(idxStr)];
            try {
              await registryFetch("/sensors", { method: "POST", body: JSON.stringify({ sensor_type: s.t, device_id: created.id, device_index: s.i ?? null }) });
              createdCount++;
            } catch {
              failedCount++;
            }
          }
        }
        setStatus({ message: `${t("registry.deviceCreated")}${createdCount ? ` ${t("registry.builtInsCreated", { n: createdCount })}` : ""}${failedCount ? ` ${t("registry.builtInsFailed", { n: failedCount })}` : ""}`, kind: "ok" });
      }
      startCreate();
      await reload();
    } catch (err) {
      setStatus({ message: String((err as Error).message ?? err), kind: "error" });
    }
  }

  async function handleDelete(d: Device) {
    if (!confirm(t("registry.confirmDeleteDevice", { name: d.device_model, id: d.dev_eui ?? d.mac_address ?? d.id }))) return;
    try {
      await registryFetch(`/devices/${d.id}`, { method: "DELETE" });
      setStatus({ message: t("registry.deleted"), kind: "ok" });
      await reload();
    } catch (err) {
      setStatus({ message: String((err as Error).message ?? err), kind: "error" });
    }
  }

  async function handleBulkDelete() {
    const ids = [...bulk.selected];
    if (!ids.length) return;
    if (!confirm(t("registry.confirmDeleteMany", { n: ids.length }))) return;
    const { message, failed } = await bulkDelete(ids, (id) => registryFetch(`/devices/${id}`, { method: "DELETE" }));
    setStatus({ message, kind: failed ? "error" : "ok" });
    bulk.clear();
    await reload();
  }

  return (
    <section>
      {!isEditing &&
        (creating ? (
          <NewDevice
            org={org}
            canAdmin={canAdmin}
            assets={assets}
            teams={myTeams}
            defaultTeamId={viewTeamId}
            onCancel={() => setCreating(false)}
            onCreated={async (msg) => {
              setCreating(false);
              setStatus({ message: msg, kind: "ok" });
              await reload();
            }}
          />
        ) : (
          <div className="mb-6">
            <Button type="button" onClick={() => setCreating(true)}>+ {t("newDevice.title")}</Button>
          </div>
        ))}
      {isEditing && (<>
      <h2 className="mb-3 text-base font-semibold">{t("registry.editDevice")}</h2>
      <form onSubmit={handleSubmit} className="mb-6 flex flex-col gap-3 rounded-lg border p-4">
        <div className="flex flex-wrap gap-3">
          <F label={t("registry.model")}>
            <select
              required
              value={form.model}
              onChange={(e) => {
                const m = catalog.data?.find((x) => x.code === e.target.value);
                setForm((f) => ({ ...f, model: e.target.value, type: m && m.device_type !== "other" ? m.device_type : f.type }));
              }}
              className="rounded border px-2 py-1.5 text-sm"
            >
              {!catalog.data?.some((x) => x.code === form.model) && <option value={form.model}>{form.model}</option>}
              {(catalog.data ?? [])
                .filter((x) => !x.aircraft && (x.device_type === form.type || x.device_type === "other"))
                .map((x) => (
                  <option key={x.code} value={x.code}>
                    {x.vendor} · {x.name} ({x.code})
                  </option>
                ))}
            </select>
          </F>
          <F label={t("registry.type")}>
            <span className="rounded border bg-muted/40 px-2 py-1.5 text-sm">{form.type}</span>
          </F>
          <F label={t("registry.serial")}>
            <input value={form.serial} onChange={(e) => setForm((f) => ({ ...f, serial: e.target.value }))} className="rounded border px-2 py-1.5 text-sm" />
          </F>
          {/* D81: typed, or scanned with a barcode reader (it types the number + Enter) */}
          <F label={t("registry.inventoryNumber")}>
            <input
              value={form.inv}
              onChange={(e) => setForm((f) => ({ ...f, inv: e.target.value }))}
              onKeyDown={(e) => e.key === "Enter" && e.preventDefault()}
              placeholder={t("registry.inventoryHint")}
              maxLength={80}
              className="rounded border px-2 py-1.5 font-mono text-sm"
            />
          </F>
        </div>
        <div className="flex flex-wrap gap-3">
          {form.type === "lorawan" && (
            <F label={t("registry.devEui")}>
              <input value={form.eui} onChange={(e) => setForm((f) => ({ ...f, eui: e.target.value }))} className="rounded border px-2 py-1.5 text-sm" />
            </F>
          )}
          {form.type === "ip" && (
            <F label={t("registry.mac")}>
              <input value={form.mac} onChange={(e) => setForm((f) => ({ ...f, mac: e.target.value }))} className="rounded border px-2 py-1.5 text-sm" />
            </F>
          )}
          <F label={t("registry.team")}>
            <select value={form.teamId} onChange={(e) => setForm((f) => ({ ...f, teamId: e.target.value, restricted: e.target.value ? f.restricted : false }))} className="rounded border px-2 py-1.5 text-sm">
              <option value="">{t("registry.orgDevice")}</option>
              {myTeams.map((tm) => (
                <option key={tm.id} value={tm.id}>{tm.name}</option>
              ))}
            </select>
          </F>
          {form.teamId && (
            <label className="flex items-center gap-1.5 self-end pb-1.5 text-sm" title={t("registry.restrictHelp")}>
              <input type="checkbox" checked={form.restricted} onChange={(e) => setForm((f) => ({ ...f, restricted: e.target.checked }))} /> {t("registry.restrictToTeam")}
            </label>
          )}
        </div>

        {builtIns && (
          <div className="flex flex-wrap gap-x-4 gap-y-2 rounded bg-muted/40 p-3">
            <p className="w-full text-xs text-muted-foreground">
              {t("registry.builtInsHelp")}
            </p>
            {builtIns.map((s, idx) => {
              const defaultChecked = s.exclusive ? false : s.defaultChecked !== false;
              const checked = builtInChecks[idx] ?? defaultChecked;
              const label = s.i ? `${s.t} (${t("registry.indexOf", { n: s.i })})` : s.t;
              return (
                <label key={idx} className="flex items-center gap-1.5 text-sm">
                  <input type="checkbox" checked={checked} onChange={(e) => setBuiltInChecks((c) => ({ ...c, [idx]: e.target.checked }))} /> {label}
                </label>
              );
            })}
          </div>
        )}

        {isEditing && editingSensors.length > 0 && (
          <div className="flex flex-wrap gap-x-4 gap-y-2 rounded bg-muted/40 p-3">
            <p className="w-full text-xs text-muted-foreground">
              {t("registry.existingSensorsHelp")}
            </p>
            {editingSensors.map((s) => (
              <label key={s.id} className="flex items-center gap-1.5 text-sm">
                <input type="checkbox" checked={existingAllow[s.id] ?? s.allow} onChange={(e) => setExistingAllow((a) => ({ ...a, [s.id]: e.target.checked }))} />
                {s.sensor_name || s.sensor_type}{s.device_index != null ? ` (${t("registry.indexOf", { n: s.device_index })})` : ""}
              </label>
            ))}
          </div>
        )}

        <div className="flex gap-2">
          <Button type="submit">{form.id ? t("registry.saveChanges") : t("registry.createDevice")}</Button>
          {form.id && <Button type="button" variant="outline" onClick={startCreate}>{t("registry.cancelEdit")}</Button>}
        </div>
      </form>
      {form.id && (
        <div className="mb-6">
          <DeviceInstallation deviceId={form.id} assets={assets} canEdit onChanged={reload} />
        </div>
      )}
      </>)}

      <h2 className="mb-3 text-base font-semibold">{t("registry.existingDevices")}</h2>
      {canAdmin && <ProvisioningBanner p={prov} />}
      <div className="mb-3 flex items-center gap-3">
        <input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder={t("prov.filter")} className="w-80 rounded border px-2 py-1.5 text-sm" />
        <select value={typeFilter} onChange={(e) => setTypeFilter(e.target.value)} className="rounded border px-2 py-1.5 text-sm">
          <option value="">{t("registry.allLower")}</option>
          <option value="lorawan">lorawan</option>
          <option value="ip">ip</option>
        </select>
        <Button variant="outline" size="sm" disabled={bulk.selected.size === 0} onClick={handleBulkDelete} className="text-red-600">{t("registry.deleteSelected")}</Button>
        {bulk.selected.size > 0 && <span className="text-xs text-muted-foreground">{bulk.selected.size} selected</span>}
      </div>
      <div className="max-h-[70vh] overflow-auto rounded-lg border">
        <table className="w-full text-sm">
          <thead className="sticky top-0 bg-background">
            <tr className="border-b text-left text-xs uppercase text-muted-foreground">
              <th className="p-2"><input type="checkbox" onChange={(e) => bulk.selectAll(filtered.map((d) => d.id), e.target.checked)} /></th>
              <SortTh k="model" sort={sort} onSort={toggle}>{t("registry.model")}</SortTh>
              <SortTh k="type" sort={sort} onSort={toggle}>{t("registry.type")}</SortTh>
              <SortTh k="identity" sort={sort} onSort={toggle}>{t("registry.identity")}</SortTh>
              <SortTh k="asset" sort={sort} onSort={toggle}>{t("registry.asset")}</SortTh>
              <SortTh k="seen" sort={sort} onSort={toggle}>{t("registry.lastActivity")}</SortTh>
              {canAdmin && <ProvisioningHeaders />}
              <th className="p-2" />
            </tr>
          </thead>
          <tbody>
            {sorted.map((d) => {
              const asset = d.asset_id ? assetById.get(d.asset_id) : undefined;
              return (
                <Fragment key={d.id}>
                <tr className="border-b hover:bg-muted/40">
                  <td className="p-2"><input type="checkbox" checked={bulk.selected.has(d.id)} onChange={(e) => bulk.toggle(d.id, e.target.checked)} /></td>
                  <td className="p-2">{d.device_model}</td>
                  <td className="p-2">
                    {d.device_type}
                    {d.kind === "gateway" && <span className="ml-1 rounded bg-muted px-1 py-0.5 text-[10px] uppercase text-muted-foreground">{t("newDevice.gatewayBadge")}</span>}
                  </td>
                  <td className="p-2 font-mono text-xs">
                    {d.dev_eui ?? d.gateway_id ?? d.mac_address ?? "—"}
                    {d.inventory_code && <span className="block text-[11px] text-muted-foreground" title={t("registry.inventoryNumber")}>{t("registry.inventoryShort", { code: d.inventory_code })}</span>}
                  </td>
                  <td className="p-2">{asset ? asset.asset_name : <span className="text-muted-foreground">{t("registry.noneLower")}</span>}</td>
                  <SeenCell seen={deviceSeen(activity, d.id)} now={now} />
                  {canAdmin && <ProvisioningCells p={prov} id={d.id} />}
                  <td className="p-2">
                    <div className="flex gap-1">
                      <Button type="button" variant="outline" size="sm" onClick={() => startEdit(d)}>{t("registry.edit")}</Button>
                      {canAdmin && d.device_type === "lorawan" && d.kind !== "gateway" && (
                        <Button type="button" variant={commandsFor === d.id ? "default" : "outline"} size="sm" onClick={() => setCommandsFor(commandsFor === d.id ? null : d.id)}>
                          {t("lns.commands")}
                        </Button>
                      )}
                      <Button type="button" variant="outline" size="sm" onClick={() => handleDelete(d)} className="text-red-600">{t("registry.delete")}</Button>
                    </div>
                  </td>
                </tr>
                {commandsFor === d.id && (
                  <tr className="bg-muted/30">
                    <td colSpan={99} className="p-3">
                      <DeviceCommandsSection org={org} deviceId={d.id} deviceName={d.serial_number ?? d.dev_eui ?? d.device_model} />
                    </td>
                  </tr>
                )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function F({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1">
      <label className="text-xs text-muted-foreground">{label}</label>
      {children}
    </div>
  );
}
