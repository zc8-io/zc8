import { useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { registryFetch } from "./api";
import { useBulkSelection, bulkDelete } from "./useBulkSelection";
import type { Device, ModbusChannel, Sensor } from "./types";
import type { Status } from "./RegistryPage";
import { t } from "@/i18n";

interface Props {
  channels: ModbusChannel[];
  devices: Device[];
  sensors: Sensor[];
  reload: () => Promise<void>;
  setStatus: (s: Status) => void;
}

type FormState = { id: string; deviceId: string; busType: ModbusChannel["bus_type"]; sensorId: string; channel: string; slaveId: string };
const emptyForm: FormState = { id: "", deviceId: "", busType: "modbus_rs485", sensorId: "", channel: "", slaveId: "" };

export function ChannelsTab({ channels, devices, sensors, reload, setStatus }: Props) {
  const [form, setForm] = useState<FormState>(emptyForm);
  const [filter, setFilter] = useState("");
  const bulk = useBulkSelection();

  const deviceById = useMemo(() => new Map(devices.map((d) => [d.id, d])), [devices]);
  const sensorById = useMemo(() => new Map(sensors.map((s) => [s.id, s])), [sensors]);
  const sensorsForDevice = useMemo(
    () => (form.deviceId ? sensors.filter((s) => s.device_id === form.deviceId) : []),
    [sensors, form.deviceId],
  );

  const filtered = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return channels.filter((c) => {
      if (!q) return true;
      const device = deviceById.get(c.device_id);
      const sensor = sensorById.get(c.sensor_id);
      const haystack = `${c.id} ${c.device_id} ${device?.device_model ?? ""} ${c.sensor_id} ${sensor?.sensor_type ?? ""} ${c.bus_type} ${c.modbus_channel} ${c.modbus_slave_id}`.toLowerCase();
      return haystack.includes(q);
    });
  }, [channels, deviceById, sensorById, filter]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const body = {
      device_id: form.deviceId,
      bus_type: form.busType,
      sensor_id: form.sensorId,
      modbus_channel: Number(form.channel),
      modbus_slave_id: Number(form.slaveId),
    };
    try {
      if (form.id) {
        await registryFetch(`/modbus-channels/${form.id}`, { method: "PATCH", body: JSON.stringify(body) });
        setStatus({ message: t("registry.channelUpdated"), kind: "ok" });
      } else {
        await registryFetch("/modbus-channels", { method: "POST", body: JSON.stringify(body) });
        setStatus({ message: t("registry.channelCreated"), kind: "ok" });
      }
      setForm(emptyForm);
      await reload();
    } catch (err) {
      setStatus({ message: String((err as Error).message ?? err), kind: "error" });
    }
  }

  async function handleDelete(c: ModbusChannel) {
    if (!confirm(t("registry.confirmDeleteChannel"))) return;
    try {
      await registryFetch(`/modbus-channels/${c.id}`, { method: "DELETE" });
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
    const { message, failed } = await bulkDelete(ids, (id) => registryFetch(`/modbus-channels/${id}`, { method: "DELETE" }));
    setStatus({ message, kind: failed ? "error" : "ok" });
    bulk.clear();
    await reload();
  }

  return (
    <section>
      <h2 className="mb-3 text-base font-semibold">{t("registry.editChannel")}</h2>
      <form onSubmit={handleSubmit} className="mb-6 flex flex-col gap-3 rounded-lg border p-4">
        <div className="flex flex-wrap gap-3">
          <F label={t("registry.busMaster")}>
            <select
              required
              value={form.deviceId}
              onChange={(e) => setForm((f) => ({ ...f, deviceId: e.target.value, sensorId: "" }))}
              className="min-w-48 rounded border px-2 py-1.5 text-sm"
            >
              <option value="">{t("registry.chooseDevice")}</option>
              {devices.map((d) => (
                <option key={d.id} value={d.id}>{d.device_model} · {d.dev_eui ?? d.mac_address ?? d.id.slice(0, 8)}</option>
              ))}
            </select>
          </F>
          <F label={t("registry.busType")}>
            <select value={form.busType} onChange={(e) => setForm((f) => ({ ...f, busType: e.target.value as ModbusChannel["bus_type"] }))} className="rounded border px-2 py-1.5 text-sm">
              <option value="modbus_rs485">modbus_rs485</option>
              <option value="modbus_rs232">modbus_rs232</option>
            </select>
          </F>
          <F label={t("registry.sensor")}>
            <select required value={form.sensorId} onChange={(e) => setForm((f) => ({ ...f, sensorId: e.target.value }))} className="min-w-48 rounded border px-2 py-1.5 text-sm" disabled={!form.deviceId}>
              <option value="">{t("registry.chooseSensor")}</option>
              {sensorsForDevice.map((s) => (
                <option key={s.id} value={s.id}>{s.sensor_name || s.sensor_type}{s.device_index != null ? ` (index ${s.device_index})` : ""}</option>
              ))}
            </select>
          </F>
        </div>
        <div className="flex flex-wrap gap-3">
          <F label={t("registry.channelNo")}>
            <input required type="number" value={form.channel} onChange={(e) => setForm((f) => ({ ...f, channel: e.target.value }))} className="w-28 rounded border px-2 py-1.5 text-sm" />
          </F>
          <F label={t("registry.slaveId")}>
            <input required type="number" value={form.slaveId} onChange={(e) => setForm((f) => ({ ...f, slaveId: e.target.value }))} className="w-28 rounded border px-2 py-1.5 text-sm" />
          </F>
        </div>
        <div className="flex gap-2">
          <Button type="submit">{form.id ? t("registry.saveChanges") : "Create channel"}</Button>
          {form.id && <Button type="button" variant="outline" onClick={() => setForm(emptyForm)}>{t("registry.cancelEdit")}</Button>}
        </div>
      </form>

      <h2 className="mb-3 text-base font-semibold">{t("registry.existingChannels")}</h2>
      <div className="mb-3 flex items-center gap-3">
        <input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder={t("registry.channelFilter")} className="w-96 rounded border px-2 py-1.5 text-sm" />
        <Button variant="outline" size="sm" disabled={bulk.selected.size === 0} onClick={handleBulkDelete} className="text-red-600">{t("registry.deleteSelected")}</Button>
        {bulk.selected.size > 0 && <span className="text-xs text-muted-foreground">{bulk.selected.size} selected</span>}
      </div>
      <div className="max-h-96 overflow-auto rounded-lg border">
        <table className="w-full text-sm">
          <thead className="sticky top-0 bg-background">
            <tr className="border-b text-left text-xs uppercase text-muted-foreground">
              <th className="p-2"><input type="checkbox" onChange={(e) => bulk.selectAll(filtered.map((c) => c.id), e.target.checked)} /></th>
              <th className="p-2">{t("registry.device")}</th>
              <th className="p-2">{t("registry.bus")}</th>
              <th className="p-2">{t("registry.sensor")}</th>
              <th className="p-2">{t("registry.channel")}</th>
              <th className="p-2">{t("registry.slaveIdShort")}</th>
              <th className="p-2" />
            </tr>
          </thead>
          <tbody>
            {filtered.map((c) => {
              const device = deviceById.get(c.device_id);
              const sensor = sensorById.get(c.sensor_id);
              return (
                <tr key={c.id} className="border-b hover:bg-muted/40">
                  <td className="p-2"><input type="checkbox" checked={bulk.selected.has(c.id)} onChange={(e) => bulk.toggle(c.id, e.target.checked)} /></td>
                  <td className="p-2">{device ? device.device_model : <span className="text-muted-foreground">?</span>}</td>
                  <td className="p-2">{c.bus_type}</td>
                  <td className="p-2">{sensor ? (sensor.sensor_name || sensor.sensor_type) : <span className="text-muted-foreground">?</span>}</td>
                  <td className="p-2">{c.modbus_channel}</td>
                  <td className="p-2">{c.modbus_slave_id}</td>
                  <td className="p-2">
                    <div className="flex gap-1">
                      <Button type="button" variant="outline" size="sm" onClick={() => setForm({
                        id: c.id, deviceId: c.device_id, busType: c.bus_type, sensorId: c.sensor_id,
                        channel: c.modbus_channel.toString(), slaveId: c.modbus_slave_id.toString(),
                      })}>
                        {t("registry.edit")}
                      </Button>
                      <Button type="button" variant="outline" size="sm" onClick={() => handleDelete(c)} className="text-red-600">{t("registry.delete")}</Button>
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
