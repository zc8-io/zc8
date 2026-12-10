import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { adminCall, catalogQuery } from "@/lib/admin-api";
import { modelCapabilitiesQuery, saveModelCapability, type ModelCapability } from "@/lib/lns";
import { DATA_CLASS_CODES, type DataClass } from "@zc8/types";
import { t } from "@/i18n";

// Platform console: the global device catalog (vendors, models, the sensor types each model
// emits). Model codes are the decoder routing key -- adding one here only makes sense once
// packages/go-parse has its decoder. apps/api/src/routes/platform.ts.
const input = "rounded border bg-background px-2 py-1.5 text-sm";

export function CatalogAdmin() {
  const query = useQuery(catalogQuery);
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [vendor, setVendor] = useState({ code: "", name: "" });
  const [model, setModel] = useState({ vendor: "", code: "", device_type: "lorawan", kind: "end_device" });
  const [sensor, setSensor] = useState({ type: "" });
  const run = useMutation({
    mutationFn: (fn: () => Promise<unknown>) => fn(),
    onMutate: () => setError(null),
    onError: (e) => setError(e instanceof Error ? e.message : String(e)),
    onSettled: () => queryClient.invalidateQueries({ queryKey: catalogQuery.queryKey }),
  });
  const act = (fn: () => Promise<unknown>) => run.mutate(fn);

  if (query.isPending) return <p className="text-sm text-muted-foreground">{t("catalog.loading")}</p>;
  if (query.isError || !query.data) return <p className="text-sm text-destructive">{query.error?.message}</p>;
  const { vendors, models, sensorTypes } = query.data;
  // Pickable sensor types: the decoder vocabulary only (go-parse record.ST), never free text.
  const vocabulary = sensorTypes.filter((tm) => tm.in_decoders);

  return (
    <section className="rounded-xl border bg-card p-4 shadow-xs">
      <h2 className="mb-1 font-semibold">{t("catalog.title")}</h2>
      <p className="mb-3 text-sm text-muted-foreground">
        {t("catalog.counts", { vendors: vendors.length, models: models.length, types: vocabulary.length })} {t("catalog.help")}
      </p>
      {error && <div className="mb-3 rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</div>}

      <div className="mb-4 grid gap-3 md:grid-cols-2">
        <form
          className="flex flex-wrap gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            act(() => adminCall("POST", "/api/platform/catalog/vendors", vendor));
            setVendor({ code: "", name: "" });
          }}
        >
          <input required placeholder={t("catalog.vendorCode")} value={vendor.code} onChange={(e) => setVendor({ ...vendor, code: e.target.value })} className={`${input} w-36`} />
          <input required placeholder={t("catalog.vendorName")} value={vendor.name} onChange={(e) => setVendor({ ...vendor, name: e.target.value })} className={`${input} flex-1`} />
          <Button type="submit" size="sm" variant="outline" disabled={run.isPending}>+ {t("catalog.vendor")}</Button>
        </form>
        <form
          className="flex flex-wrap gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            act(() => adminCall("POST", "/api/platform/catalog/models", model));
            setModel({ ...model, code: "" });
          }}
        >
          <select required value={model.vendor} onChange={(e) => setModel({ ...model, vendor: e.target.value })} className={input} aria-label={t("catalog.vendor")}>
            <option value="">{t("catalog.vendor")}…</option>
            {vendors.map((v) => (
              <option key={v.code} value={v.code}>{v.name}</option>
            ))}
          </select>
          <input required placeholder={t("catalog.modelCode")} value={model.code} onChange={(e) => setModel({ ...model, code: e.target.value })} className={`${input} w-40`} />
          <select value={model.device_type} onChange={(e) => setModel({ ...model, device_type: e.target.value })} className={input} aria-label={t("start.type")}>
            <option value="lorawan">LoRaWAN</option>
            <option value="ip">IP</option>
            <option value="other">{t("orgRequests.segment.other")}</option>
          </select>
          {/* D88: a virtual model is a computed data source (no hardware): its devices get no inventory item */}
          <select value={model.kind} onChange={(e) => setModel({ ...model, kind: e.target.value })} className={input} aria-label={t("catalog.kind")}>
            <option value="end_device">{t("catalog.kindDevice")}</option>
            <option value="gateway">{t("catalog.kindGateway")}</option>
            <option value="virtual">{t("catalog.kindVirtual")}</option>
          </select>
          <Button type="submit" size="sm" variant="outline" disabled={run.isPending}>+ {t("catalog.model")}</Button>
        </form>
      </div>

      <ul className="divide-y text-sm">
        {models.map((m) => (
          <li key={m.code} className="py-2">
            <button type="button" className="flex w-full items-center justify-between text-left" onClick={() => setOpen(open === m.code ? null : m.code)} aria-expanded={open === m.code}>
              <span>
                <span className="font-medium">{m.code.toUpperCase()}</span> <span className="text-muted-foreground">· {m.vendor} · {m.device_type} · {t(`influx.class.${m.data_class ?? "iot"}`)}</span>
              </span>
              <span className="text-xs text-muted-foreground">
                {t("catalog.modelCounts", { sensors: m.sensors.length, devices: m.devices })}
              </span>
            </button>
            {open === m.code && (
              <div className="mt-2 pl-2">
                {/* D79: the kind of data this model's readings are -- which InfluxDB databases they go to */}
                <label className="mb-2 flex flex-wrap items-center gap-2 text-xs">
                  <span className="text-muted-foreground">{t("catalog.dataClass")}</span>
                  <select
                    className={`${input} h-7 py-0 text-xs`}
                    value={m.data_class ?? ""}
                    onChange={(e) => act(() => adminCall("PATCH", `/api/platform/catalog/models/${m.code}`, { data_class: e.target.value || null }))}
                  >
                    <option value="">{t("influx.class.iot")} ({t("catalog.dataClassDefault")})</option>
                    {DATA_CLASS_CODES.filter((c) => c !== "iot").map((c) => (
                      <option key={c} value={c}>{t(`influx.class.${c}`)}</option>
                    ))}
                  </select>
                  <span className="text-muted-foreground">{t("catalog.dataClassHelp")}</span>
                </label>
                <div className="mb-2 flex flex-wrap gap-1.5">
                  {m.sensors.map((s) => (
                    <span key={s.sensor_type} className="flex items-center gap-1 rounded bg-muted px-2 py-0.5 text-xs">
                      {s.sensor_type}
                      {s.unit && <span className="text-muted-foreground">({s.unit})</span>}
                      <span className="text-muted-foreground">{s.value_type}</span>
                      <select
                        className="rounded border-0 bg-transparent p-0 text-xs text-muted-foreground"
                        value={s.data_class ?? ""}
                        title={t("catalog.sensorClassHelp")}
                        aria-label={`${t("catalog.dataClass")} ${s.sensor_type}`}
                        onChange={(e) =>
                          act(() => adminCall("PUT", `/api/platform/catalog/models/${m.code}/sensors/${encodeURIComponent(s.sensor_type)}`, { value_type: s.value_type, data_class: (e.target.value || null) as DataClass | null }))
                        }
                      >
                        <option value="">{t("catalog.sensorClassModel")}</option>
                        {DATA_CLASS_CODES.map((c) => (
                          <option key={c} value={c}>{t(`influx.class.${c}`)}</option>
                        ))}
                      </select>
                      <button
                        type="button"
                        aria-label={`${t("common.remove")} ${s.sensor_type}`}
                        className="ml-1 text-muted-foreground hover:text-destructive"
                        onClick={() => act(() => adminCall("DELETE", `/api/platform/catalog/models/${m.code}/sensors/${encodeURIComponent(s.sensor_type)}`))}
                      >
                        ×
                      </button>
                    </span>
                  ))}
                </div>
                <form
                  className="flex flex-wrap gap-2"
                  onSubmit={(e) => {
                    e.preventDefault();
                    act(() =>
                      // unit, kind and value type come from the sensor type (the decoders' vocabulary, D86)
                      adminCall("PUT", `/api/platform/catalog/models/${m.code}/sensors/${encodeURIComponent(sensor.type)}`, {}),
                    );
                    setSensor({ type: "" });
                  }}
                >
                  <select
                    required
                    value={sensor.type}
                    aria-label={t("catalog.sensorType")}
                    onChange={(e) => setSensor({ type: e.target.value })}
                    className={`${input} w-64`}
                  >
                    <option value="">{t("catalog.sensorType")}…</option>
                    {vocabulary
                      .filter((tm) => !m.sensors.some((s) => s.sensor_type === tm.code))
                      .map((tm) => (
                        <option key={tm.code} value={tm.code}>{tm.code}{tm.unit ? ` (${tm.unit})` : ""}</option>
                      ))}
                  </select>
                  <span className="self-center text-xs text-muted-foreground">{t("catalog.unitFromType")}</span>
                  <Button type="submit" size="sm" variant="outline" disabled={run.isPending}>{t("catalog.saveSensor")}</Button>
                </form>
              </div>
            )}
          </li>
        ))}
      </ul>
      <DownlinkCapabilities />
    </section>
  );
}

// Per-model downlink capabilities (DECISIONS.md D33): port, payload limit, and -- for meters with
// a selectable measurement set (Kron KS3000) -- the selection frame from the vendor's manual:
// prefix bytes + optional count byte + one id per measurement (ids from the decoder) + suffix.
function DownlinkCapabilities() {
  const qc = useQueryClient();
  const caps = useQuery(modelCapabilitiesQuery());
  const [edit, setEdit] = useState<string | null>(null);
  const [f, setF] = useState({ downlinkFPort: "", maxPayload: "51", frame: false, fPort: "", prefixHex: "", countByte: false, suffixHex: "", maxIds: "10" });
  const [msg, setMsg] = useState<string | null>(null);
  if (!caps.data) return null;
  const open = (c: ModelCapability) => {
    setEdit(c.deviceModel);
    setMsg(null);
    const m = c.measurementFrame;
    setF({ downlinkFPort: c.downlinkFPort?.toString() ?? "", maxPayload: String(c.maxPayload), frame: !!m, fPort: m?.fPort.toString() ?? "", prefixHex: m?.prefixHex ?? "", countByte: m?.countByte ?? false, suffixHex: m?.suffixHex ?? "", maxIds: String(m?.maxIds ?? 10) });
  };
  return (
    <div className="mt-6">
      <h3 className="font-semibold">{t("catalog.downlinks.title")}</h3>
      <p className="mb-2 text-xs text-muted-foreground">{t("catalog.downlinks.help")}</p>
      <ul className="divide-y rounded border text-sm">
        {caps.data.map((c) => (
          <li key={c.deviceModel} className="space-y-2 p-2">
            <div className="flex flex-wrap items-center gap-3">
              <span className="font-mono font-medium">{c.deviceModel}</span>
              <span className="text-xs text-muted-foreground">fPort {c.downlinkFPort ?? "—"} · {t("catalog.downlinks.max", { n: c.maxPayload })}</span>
              <span className={`rounded px-1.5 py-0.5 text-xs ${c.measurementFrame ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300" : "bg-muted text-muted-foreground"}`}>
                {c.measurementFrame ? t("catalog.downlinks.frameSet", { n: c.measurementFrame.maxIds }) : t("catalog.downlinks.noFrame")}
              </span>
              <Button size="sm" variant="ghost" className="ml-auto" onClick={() => (edit === c.deviceModel ? setEdit(null) : open(c))}>
                {edit === c.deviceModel ? t("common.close") : t("common.edit")}
              </Button>
            </div>
            {edit === c.deviceModel && (
              <form
                className="flex flex-wrap items-end gap-2"
                onSubmit={async (e) => {
                  e.preventDefault();
                  setMsg(null);
                  try {
                    await saveModelCapability(c.deviceModel, {
                      downlinkFPort: f.downlinkFPort ? Number(f.downlinkFPort) : null,
                      maxPayload: Number(f.maxPayload),
                      measurementFrame: f.frame ? { fPort: Number(f.fPort), prefixHex: f.prefixHex.replace(/\s+/g, ""), countByte: f.countByte, suffixHex: f.suffixHex.replace(/\s+/g, ""), maxIds: Number(f.maxIds) } : null,
                    });
                    await qc.invalidateQueries({ queryKey: modelCapabilitiesQuery().queryKey });
                    setEdit(null);
                  } catch (err) {
                    setMsg((err as Error).message);
                  }
                }}
              >
                <label className="flex flex-col text-xs text-muted-foreground">fPort<input className={`${input} w-20`} type="number" min={1} max={223} value={f.downlinkFPort} onChange={(e) => setF({ ...f, downlinkFPort: e.target.value })} /></label>
                <label className="flex flex-col text-xs text-muted-foreground">{t("catalog.downlinks.maxPayload")}<input className={`${input} w-20`} type="number" min={11} max={242} value={f.maxPayload} onChange={(e) => setF({ ...f, maxPayload: e.target.value })} /></label>
                <label className="flex items-center gap-1 text-xs"><input type="checkbox" checked={f.frame} onChange={(e) => setF({ ...f, frame: e.target.checked })} /> {t("catalog.downlinks.hasFrame")}</label>
                {f.frame && (
                  <>
                    <label className="flex flex-col text-xs text-muted-foreground">{t("catalog.downlinks.frameFPort")}<input required className={`${input} w-20`} type="number" min={1} max={223} value={f.fPort} onChange={(e) => setF({ ...f, fPort: e.target.value })} /></label>
                    <label className="flex flex-col text-xs text-muted-foreground">{t("catalog.downlinks.prefix")}<input className={`${input} w-28 font-mono`} placeholder="hex" value={f.prefixHex} onChange={(e) => setF({ ...f, prefixHex: e.target.value })} /></label>
                    <label className="flex items-center gap-1 text-xs"><input type="checkbox" checked={f.countByte} onChange={(e) => setF({ ...f, countByte: e.target.checked })} /> {t("catalog.downlinks.countByte")}</label>
                    <label className="flex flex-col text-xs text-muted-foreground">{t("catalog.downlinks.suffix")}<input className={`${input} w-28 font-mono`} placeholder="hex" value={f.suffixHex} onChange={(e) => setF({ ...f, suffixHex: e.target.value })} /></label>
                    <label className="flex flex-col text-xs text-muted-foreground">{t("catalog.downlinks.maxIds")}<input required className={`${input} w-20`} type="number" min={1} max={64} value={f.maxIds} onChange={(e) => setF({ ...f, maxIds: e.target.value })} /></label>
                  </>
                )}
                <Button size="sm" type="submit">{t("common.save")}</Button>
                {msg && <span className="text-xs text-destructive">{msg}</span>}
              </form>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
