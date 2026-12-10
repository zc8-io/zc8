import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useNow } from "@/features/can2/use-now";
import { activityQuery, deviceSeen, sensorLast } from "./activity";
import { useSort } from "./use-sort";
import { SeenCell, SortTh, ValueCell } from "./table-parts";
import { Button } from "@/components/ui/button";
import { registryFetch } from "./api";
import { useBulkSelection, bulkDelete } from "./useBulkSelection";
import type { Asset, Device, Sensor } from "./types";
import type { Status } from "./RegistryPage";
import { t } from "@/i18n";

interface Props {
  sensors: Sensor[];
  devices: Device[];
  assets: Asset[];
  reload: () => Promise<void>;
  setStatus: (s: Status) => void;
}

type FormState = { id: string; type: string; deviceId: string; index: string; name: string; allow: boolean; assetId: string; origAllow?: boolean };
const emptyForm: FormState = { id: "", type: "", deviceId: "", index: "", name: "", allow: true, assetId: "" };

export function SensorsTab({ sensors, devices, assets, reload, setStatus }: Props) {
  const [form, setForm] = useState<FormState>(emptyForm);
  const [filter, setFilter] = useState("");
  const bulk = useBulkSelection();

  const deviceById = useMemo(() => new Map(devices.map((d) => [d.id, d])), [devices]);
  const assetById = useMemo(() => new Map(assets.map((a) => [a.id, a])), [assets]);

  const filtered = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return sensors.filter((s) => {
      if (!q) return true;
      const device = deviceById.get(s.device_id);
      const haystack = `${s.id} ${s.sensor_type} ${s.sensor_name ?? ""} ${s.device_id} ${device?.device_model ?? ""} ${device?.dev_eui ?? ""} ${device?.mac_address ?? ""}`.toLowerCase();
      return haystack.includes(q);
    });
  }, [sensors, deviceById, filter]);

  const activity = useQuery(activityQuery).data;
  const now = useNow(30_000);
  const { sorted, sort, toggle } = useSort(filtered, {
    type: (s) => s.sensor_type,
    name: (s) => s.sensor_name,
    device: (s) => deviceById.get(s.device_id)?.device_model,
    index: (s) => s.device_index,
    asset: (s) => (s.asset_id ? assetById.get(s.asset_id)?.asset_name : null),
    active: (s) => (s.allow ? 2 : s.inactive_reason ? 1 : 0),
    value: (s) => sensorLast(activity, s)?.v,
    seen: (s) => sensorLast(activity, s)?.t ?? deviceSeen(activity, s.device_id)?.t,
  });

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const body = {
      sensor_type: form.type.trim(),
      device_id: form.deviceId,
      device_index: form.index.trim() !== "" ? Number(form.index) : null,
      sensor_name: form.name.trim() || null,
      // Only when changed: sending it makes the state a person's choice (clears zc8's automatic one).
      ...(form.id && form.allow === form.origAllow ? {} : { allow: form.allow }),
      asset_id: form.assetId || null,
    };
    try {
      if (form.id) {
        await registryFetch(`/sensors/${form.id}`, { method: "PATCH", body: JSON.stringify(body) });
        setStatus({ message: t("registry.sensorUpdated"), kind: "ok" });
      } else {
        await registryFetch("/sensors", { method: "POST", body: JSON.stringify(body) });
        setStatus({ message: t("registry.sensorCreated"), kind: "ok" });
      }
      setForm(emptyForm);
      await reload();
    } catch (err) {
      setStatus({ message: String((err as Error).message ?? err), kind: "error" });
    }
  }

  async function handleDelete(s: Sensor) {
    if (!confirm(t("registry.confirmDeleteSensor", { name: s.sensor_name || s.sensor_type }))) return;
    try {
      await registryFetch(`/sensors/${s.id}`, { method: "DELETE" });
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
    const { message, failed } = await bulkDelete(ids, (id) => registryFetch(`/sensors/${id}`, { method: "DELETE" }));
    setStatus({ message, kind: failed ? "error" : "ok" });
    bulk.clear();
    await reload();
  }

  return (
    <section>
      <h2 className="mb-3 text-base font-semibold">{t("registry.editSensor")}</h2>
      <form onSubmit={handleSubmit} className="mb-6 flex flex-col gap-3 rounded-lg border p-4">
        <div className="flex flex-wrap gap-3">
          <F label={t("registry.sensorType")}>
            <input required value={form.type} onChange={(e) => setForm((f) => ({ ...f, type: e.target.value }))} placeholder="water_level" className="rounded border px-2 py-1.5 text-sm" />
          </F>
          <F label={t("registry.device")}>
            <select required value={form.deviceId} onChange={(e) => setForm((f) => ({ ...f, deviceId: e.target.value }))} className="min-w-48 rounded border px-2 py-1.5 text-sm">
              <option value="">{t("registry.chooseDevice")}</option>
              {devices.map((d) => (
                <option key={d.id} value={d.id}>{d.device_model} · {d.dev_eui ?? d.mac_address ?? d.id.slice(0, 8)}</option>
              ))}
            </select>
          </F>
          <F label={t("registry.deviceIndex")}>
            <input type="number" value={form.index} onChange={(e) => setForm((f) => ({ ...f, index: e.target.value }))} className="w-24 rounded border px-2 py-1.5 text-sm" />
          </F>
        </div>
        <div className="flex flex-wrap items-end gap-3">
          <F label={t("registry.displayName")}>
            <input value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} className="rounded border px-2 py-1.5 text-sm" />
          </F>
          <F label={t("registry.assetOverride")}>
            <select value={form.assetId} onChange={(e) => setForm((f) => ({ ...f, assetId: e.target.value }))} className="rounded border px-2 py-1.5 text-sm">
              <option value="">{t("registry.useDeviceAsset")}</option>
              {assets.map((a) => (
                <option key={a.id} value={a.id}>{a.asset_name} ({a.asset_slug})</option>
              ))}
            </select>
          </F>
          <label className="flex items-center gap-1.5 pb-1.5 text-sm">
            <input type="checkbox" checked={form.allow} onChange={(e) => setForm((f) => ({ ...f, allow: e.target.checked }))} /> {t("registry.active")}
          </label>
        </div>
        <div className="flex gap-2">
          <Button type="submit">{form.id ? t("registry.saveChanges") : t("registry.createSensor")}</Button>
          {form.id && <Button type="button" variant="outline" onClick={() => setForm(emptyForm)}>{t("registry.cancelEdit")}</Button>}
        </div>
      </form>

      <h2 className="mb-3 text-base font-semibold">{t("registry.existingSensors")}</h2>
      <div className="mb-3 flex items-center gap-3">
        <input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder={t("registry.sensorFilter")} className="w-96 rounded border px-2 py-1.5 text-sm" />
        <Button variant="outline" size="sm" disabled={bulk.selected.size === 0} onClick={handleBulkDelete} className="text-red-600">{t("registry.deleteSelected")}</Button>
        {bulk.selected.size > 0 && <span className="text-xs text-muted-foreground">{bulk.selected.size} selected</span>}
      </div>
      <div className="max-h-[70vh] overflow-auto rounded-lg border">
        <table className="w-full text-sm">
          <thead className="sticky top-0 bg-background">
            <tr className="border-b text-left text-xs uppercase text-muted-foreground">
              <th className="p-2"><input type="checkbox" onChange={(e) => bulk.selectAll(filtered.map((s) => s.id), e.target.checked)} /></th>
              <SortTh k="type" sort={sort} onSort={toggle}>{t("registry.type")}</SortTh>
              <SortTh k="name" sort={sort} onSort={toggle}>{t("registry.name")}</SortTh>
              <SortTh k="device" sort={sort} onSort={toggle}>{t("registry.device")}</SortTh>
              <SortTh k="index" sort={sort} onSort={toggle}>{t("registry.index")}</SortTh>
              <SortTh k="asset" sort={sort} onSort={toggle}>{t("registry.asset")}</SortTh>
              <SortTh k="active" sort={sort} onSort={toggle}>{t("registry.active")}</SortTh>
              <SortTh k="value" sort={sort} onSort={toggle}>{t("registry.lastValue")}</SortTh>
              <SortTh k="seen" sort={sort} onSort={toggle}>{t("registry.lastActivity")}</SortTh>
              <th className="p-2" />
            </tr>
          </thead>
          <tbody>
            {sorted.map((s) => {
              const device = deviceById.get(s.device_id);
              const last = sensorLast(activity, s);
              const asset = s.asset_id ? assetById.get(s.asset_id) : undefined;
              return (
                <tr key={s.id} className="border-b hover:bg-muted/40">
                  <td className="p-2"><input type="checkbox" checked={bulk.selected.has(s.id)} onChange={(e) => bulk.toggle(s.id, e.target.checked)} /></td>
                  <td className="p-2">{s.sensor_type}</td>
                  <td className="p-2">{s.sensor_name || <span className="text-muted-foreground">—</span>}</td>
                  <td className="p-2">{device ? device.device_model : <span className="text-muted-foreground">?</span>}</td>
                  <td className="p-2">{s.device_index ?? <span className="text-muted-foreground">—</span>}</td>
                  <td className="p-2">{asset ? asset.asset_name : <span className="text-muted-foreground">{t("registry.devicesAsset")}</span>}</td>
                  <td className="p-2">
                    {s.allow ? "yes" : s.inactive_reason === "never_reported" ? (
                      <span className="text-xs text-muted-foreground" title={t("registry.autoInactiveHelp")}>{t("registry.autoInactive")}</span>
                    ) : (
                      <span className="text-red-600">no</span>
                    )}
                  </td>
                  <ValueCell last={last} now={now} />
                  <SeenCell seen={last ? { t: last.t, source: deviceSeen(activity, s.device_id)?.source ?? "influx" } : deviceSeen(activity, s.device_id)} now={now} />
                  <td className="p-2">
                    <div className="flex gap-1">
                      <Button type="button" variant="outline" size="sm" onClick={() => setForm({
                        id: s.id, type: s.sensor_type, deviceId: s.device_id, index: s.device_index?.toString() ?? "",
                        name: s.sensor_name ?? "", allow: s.allow, origAllow: s.allow, assetId: s.asset_id ?? "",
                      })}>
                        {t("registry.edit")}
                      </Button>
                      <Button type="button" variant="outline" size="sm" onClick={() => handleDelete(s)} className="text-red-600">{t("registry.delete")}</Button>
                    </div>
                  </td>
                </tr>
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
