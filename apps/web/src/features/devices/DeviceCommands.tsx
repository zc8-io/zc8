import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import {
  CRON_PRESETS,
  applySettings,
  cancelCommandJob,
  createSchedule,
  deleteSchedule,
  deviceCommandsQuery,
  saveDeviceConfig,
  sendCommand,
  startRotation,
  updateSchedule,
  type DeviceCommands as DC,
  type DownlinkStatus,
  type JobStatus,
  type Param,
  type ScheduleAction,
  type SettingsField,
} from "@/lib/lns";
import { fmtDateTime, fmtNumber, t } from "@/i18n";

// A device's command panel (DECISIONS.md D33): commands with typed parameters, the measurement
// rotation (KS3000-style meters), desired settings (UC100/UC300), schedules, and the engine's jobs
// and downlinks. Bytes are always built server-side; this only names actions and parameters.
const input = "rounded border bg-background px-2 py-1 text-sm";
type Tab = "commands" | "measurements" | "settings" | "automation" | "history";

const DL_CLASS: Record<DownlinkStatus, string> = {
  queued: "bg-amber-500/15 text-amber-700 dark:text-amber-300",
  sent: "bg-sky-500/15 text-sky-700 dark:text-sky-300",
  delivered: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
  failed: "bg-destructive/15 text-destructive",
  expired: "bg-muted text-muted-foreground",
};
const JOB_CLASS: Record<JobStatus, string> = {
  running: "bg-sky-500/15 text-sky-700 dark:text-sky-300",
  done: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
  failed: "bg-destructive/15 text-destructive",
  cancelled: "bg-muted text-muted-foreground",
};

export function DeviceCommands({ org, deviceId, deviceName }: { org: string; deviceId: string; deviceName: string }) {
  const qc = useQueryClient();
  const q = useQuery({
    ...deviceCommandsQuery(org, deviceId),
    refetchInterval: (query) => (query.state.data?.jobs.some((j) => j.status === "running") || query.state.data?.recent.some((r) => r.status === "queued") ? 8000 : 30_000),
  });
  const [tab, setTab] = useState<Tab>("commands");
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  if (q.isPending) return <p className="text-sm text-muted-foreground">{t("common.loading")}</p>;
  if (q.isError) return <p className="text-sm text-destructive">{q.error.message}</p>;
  const d = q.data;
  const refresh = () => qc.invalidateQueries({ queryKey: deviceCommandsQuery(org, deviceId).queryKey });
  const run = async (fn: () => Promise<unknown>, ok: string) => {
    setBusy(true);
    setNote(null);
    try {
      await fn();
      setNote({ ok: true, text: ok });
    } catch (err) {
      setNote({ ok: false, text: (err as Error).message });
    } finally {
      setBusy(false);
      await refresh();
    }
  };
  const tabs: Tab[] = ["commands", ...(d.measurements ? (["measurements"] as const) : []), ...(d.settingsFields ? (["settings"] as const) : []), "automation", "history"];
  const ctx = { org, deviceId, deviceName, d, busy, run };

  return (
    <div className="space-y-3">
      <LinkStrip d={d} />
      <div className="flex flex-wrap gap-1" role="tablist">
        {tabs.map((k) => (
          <button
            key={k}
            role="tab"
            aria-selected={tab === k}
            onClick={() => setTab(k)}
            className={`rounded px-2.5 py-1 text-xs font-medium ${tab === k ? "bg-primary text-primary-foreground" : "bg-muted text-muted-foreground hover:text-foreground"}`}
          >
            {t(`lns.panel.tabs.${k}`)}
            {k === "history" && d.jobs.some((j) => j.status === "running") && <span className="ml-1 inline-block size-1.5 rounded-full bg-sky-500 align-middle" />}
          </button>
        ))}
      </div>
      {!d.canSend && <p className="text-xs text-muted-foreground">{d.reason ?? t("lns.cmd.noPermission")}</p>}
      {note && (
        <p className={`text-xs ${note.ok ? "text-muted-foreground" : "text-destructive"}`} role="status">
          {note.text}
        </p>
      )}
      {tab === "commands" && <CommandsTab {...ctx} />}
      {tab === "measurements" && d.measurements && <MeasurementsTab key={d.configs.measurements?.desiredVersion ?? 0} {...ctx} />}
      {tab === "settings" && d.settingsFields && <SettingsTab key={d.configs.settings?.desiredVersion ?? 0} {...ctx} fields={d.settingsFields} />}
      {tab === "automation" && <AutomationTab {...ctx} />}
      {tab === "history" && <HistoryTab {...ctx} />}
    </div>
  );
}

// Collapsible commands block for other screens (the sensor map's side panel): renders nothing for
// devices with no commands, measurements or settings.
export function DeviceCommandsSection({ org, deviceId, deviceName, className }: { org: string; deviceId: string; deviceName: string; className?: string }) {
  const q = useQuery(deviceCommandsQuery(org, deviceId));
  const [open, setOpen] = useState(false);
  const d = q.data;
  if (!d || (!d.commands.length && !d.measurements && !d.settingsFields)) return null;
  return (
    <div className={className}>
      <button className="flex w-full items-center justify-between text-sm font-medium" onClick={() => setOpen(!open)} aria-expanded={open}>
        {t("lns.commands")}
        <span className="text-xs text-muted-foreground">{open ? "▴" : "▾"}</span>
      </button>
      {open && (
        <div className="mt-2">
          <DeviceCommands org={org} deviceId={deviceId} deviceName={deviceName} />
        </div>
      )}
    </div>
  );
}

type Ctx = { org: string; deviceId: string; deviceName: string; d: DC; busy: boolean; run: (fn: () => Promise<unknown>, ok: string) => Promise<void> };

function LinkStrip({ d }: { d: DC }) {
  if (!d.link) return null;
  const l = d.link;
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
      <span className="font-mono">{l.devEui}</span>
      {l.lastSeenAt && <span>{t("lns.panel.lastSeen", { when: fmtDateTime(l.lastSeenAt) })}</span>}
      {l.rssi !== null && <span>RSSI {l.rssi} dBm{l.snr !== null ? ` · SNR ${fmtNumber(l.snr, { maximumFractionDigits: 1 })} dB` : ""}</span>}
      {l.dr !== null && <span>DR{l.dr}</span>}
      {l.batteryLevel !== null && <span>{t("lns.panel.battery", { pct: fmtNumber(l.batteryLevel, { maximumFractionDigits: 0 }) })}</span>}
      <span className={`rounded px-1.5 py-0.5 ${d.events ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300" : "bg-muted"}`} title={t(d.events ? "lns.panel.eventsOnHelp" : "lns.panel.eventsOffHelp")}>
        {t(d.events ? "lns.panel.eventsOn" : "lns.panel.eventsOff")}
      </span>
    </div>
  );
}

function defaults(params: Param[]) {
  return Object.fromEntries(params.map((p) => [p.name, p.default ?? (p.type === "enum" ? p.options[0]?.value : p.min)]));
}

function ParamInputs({ params, value, onChange }: { params: Param[]; value: Record<string, unknown>; onChange: (v: Record<string, unknown>) => void }) {
  return (
    <>
      {params.map((p) => (
        <label key={p.name} className="flex flex-col gap-0.5 text-xs text-muted-foreground">
          {p.label}
          {p.type === "enum" ? (
            <select className={input} value={String(value[p.name] ?? "")} onChange={(e) => onChange({ ...value, [p.name]: Number(e.target.value) })}>
              {p.options.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          ) : (
            <span className="flex items-center gap-1">
              <input type="number" className={`${input} w-28`} min={p.min} max={p.max} value={String(value[p.name] ?? "")} onChange={(e) => onChange({ ...value, [p.name]: e.target.value === "" ? "" : Number(e.target.value) })} />
              {p.unit && <span>{p.unit}</span>}
            </span>
          )}
        </label>
      ))}
    </>
  );
}

function CommandsTab({ org, deviceId, deviceName, d, busy, run }: Ctx) {
  const [open, setOpen] = useState<string | null>(null);
  const [params, setParams] = useState<Record<string, unknown>>({});
  if (!d.commands.length) return <p className="text-sm text-muted-foreground">{t("lns.cmd.none")}</p>;
  const send = (name: string, label: string, p?: Record<string, unknown>) => {
    if (!window.confirm(t("lns.cmd.confirm", { label, device: deviceName }))) return;
    void run(() => sendCommand(org, deviceId, name, p), t("lns.cmd.sent"));
    setOpen(null);
  };
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-2">
        {d.commands.map((c) => (
          <Button
            key={c.name}
            size="sm"
            variant={open === c.name ? "default" : "outline"}
            disabled={!d.canSend || busy}
            onClick={() => {
              if (!c.params.length) return send(c.name, c.label);
              setParams(defaults(c.params));
              setOpen(open === c.name ? null : c.name);
            }}
          >
            {c.label}
            {c.params.length > 0 && <span className="ml-1 text-muted-foreground">…</span>}
            {c.transport === "nats" && <span className="ml-1.5 rounded bg-muted px-1 text-[10px] text-muted-foreground">NATS</span>}
          </Button>
        ))}
      </div>
      {open &&
        (() => {
          const c = d.commands.find((x) => x.name === open)!;
          return (
            <div className="flex flex-wrap items-end gap-3 rounded border p-3">
              <ParamInputs params={c.params} value={params} onChange={setParams} />
              <Button size="sm" disabled={busy} onClick={() => send(c.name, c.label, params)}>
                {t("lns.panel.send")}
              </Button>
            </div>
          );
        })()}
    </div>
  );
}

type Mode = "off" | "rotating" | "pinned";

function MeasurementsTab({ org, deviceId, d, busy, run }: Ctx) {
  const m = d.measurements!;
  const saved = (d.configs.measurements?.desired ?? {}) as { pinned?: string[]; rotating?: string[] };
  const reporting = d.lastUplink?.sensorTypes ?? [];
  const [modes, setModes] = useState<Record<string, Mode>>(() => {
    const init: Record<string, Mode> = {};
    // Nothing saved yet: start from what the device reports today, all pinned.
    const pinned = saved.pinned ?? (saved.rotating ? [] : reporting.filter((s) => m.available.includes(s)));
    for (const s of pinned) init[s] = "pinned";
    for (const s of saved.rotating ?? []) init[s] = "rotating";
    return init;
  });
  const pinned = m.available.filter((s) => modes[s] === "pinned");
  const rotating = m.available.filter((s) => modes[s] === "rotating");
  const maxIds = m.maxIds ?? 10;
  const room = maxIds - pinned.length;
  const pages = rotating.length ? (room > 0 ? Math.ceil(rotating.length / room) : Infinity) : 1;
  const cycle = (s: string) => setModes((x) => ({ ...x, [s]: x[s] === "pinned" ? "off" : x[s] === "rotating" ? "pinned" : "rotating" }));
  const rotationJob = d.jobs.find((j) => j.kind === "rotation" && j.status === "running");

  return (
    <div className="space-y-3">
      {!m.frameConfigured && <p className="rounded border border-amber-500/40 bg-amber-500/10 p-2 text-xs">{t("lns.panel.frameMissing", { model: d.model })}</p>}
      {reporting.length > 0 && (
        <div className="text-xs">
          <span className="text-muted-foreground">{t("lns.panel.reporting", { when: fmtDateTime(d.lastUplink!.at) })}</span>
          <div className="mt-1 flex flex-wrap gap-1">
            {reporting.map((s) => (
              <span key={s} className="rounded bg-muted px-1.5 py-0.5 font-mono">
                {s}
              </span>
            ))}
          </div>
        </div>
      )}
      <p className="text-xs text-muted-foreground">{t("lns.panel.measureHelp")}</p>
      <div className="flex flex-wrap gap-1">
        {m.available.map((s) => (
          <button
            key={s}
            onClick={() => cycle(s)}
            disabled={!d.canSend}
            className={`rounded border px-1.5 py-0.5 font-mono text-xs ${
              modes[s] === "pinned" ? "border-primary bg-primary text-primary-foreground" : modes[s] === "rotating" ? "border-sky-500 bg-sky-500/15" : "text-muted-foreground"
            }`}
            title={t(`lns.panel.mode.${modes[s] ?? "off"}`)}
          >
            {modes[s] === "pinned" ? "● " : modes[s] === "rotating" ? "↻ " : ""}
            {s}
          </button>
        ))}
      </div>
      <p className={`text-xs ${pages === Infinity || pinned.length > maxIds ? "text-destructive" : "text-muted-foreground"}`}>
        {pinned.length > maxIds || pages === Infinity
          ? t("lns.panel.tooMany", { max: maxIds })
          : t("lns.panel.plan", { pinned: pinned.length, rotating: rotating.length, pages, max: maxIds })}
      </p>
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant="outline"
          disabled={!d.canSend || busy || pages === Infinity || pinned.length > maxIds || pinned.length + rotating.length === 0}
          onClick={() => run(() => saveDeviceConfig(org, deviceId, "measurements", { pinned, rotating }), t("lns.panel.saved"))}
        >
          {t("common.save")}
        </Button>
        <Button size="sm" disabled={!d.canSend || busy || !m.frameConfigured || !d.configs.measurements} onClick={() => run(() => startRotation(org, deviceId), t("lns.panel.rotationStarted"))}>
          {rotationJob ? t("lns.panel.restartRotation") : t("lns.panel.startRotation")}
        </Button>
      </div>
      {rotationJob && (
        <p className="text-xs text-muted-foreground">
          {t("lns.panel.rotationRunning", { step: rotationJob.step + 1, pages: rotationJob.steps.length, cycles: rotationJob.cycles })}
        </p>
      )}
    </div>
  );
}

function SettingsTab({ org, deviceId, d, busy, run, fields }: Ctx & { fields: SettingsField[] }) {
  const cfg = d.configs.settings;
  const [doc, setDoc] = useState<Record<string, unknown>>(() => structuredClone(cfg?.desired ?? {}));
  const pending = cfg && cfg.appliedVersion !== cfg.desiredVersion;
  return (
    <div className="space-y-3">
      <p className="text-xs text-muted-foreground">
        {cfg
          ? pending
            ? t("lns.panel.settingsPending", { desired: cfg.desiredVersion, applied: cfg.appliedVersion ?? "—" })
            : t("lns.panel.settingsApplied", { v: cfg.desiredVersion })
          : t("lns.panel.settingsNone")}
      </p>
      {fields.map((f) =>
        f.type === "number" ? (
          <label key={f.name} className="flex items-center gap-2 text-sm">
            <span className="w-64 text-muted-foreground">{f.label}</span>
            <input
              type="number"
              className={`${input} w-32`}
              min={f.min}
              max={f.max}
              value={doc[f.name] === undefined ? "" : String(doc[f.name])}
              onChange={(e) => setDoc((x) => {
                const n = { ...x };
                if (e.target.value === "") delete n[f.name];
                else n[f.name] = Number(e.target.value);
                return n;
              })}
            />
            {f.unit && <span className="text-xs text-muted-foreground">{f.unit}</span>}
          </label>
        ) : (
          <ListField key={f.name} field={f} rows={(doc[f.name] as Record<string, unknown>[] | undefined) ?? []} onChange={(rows) => setDoc((x) => ({ ...x, [f.name]: rows }))} />
        ),
      )}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" disabled={!d.canSend || busy} onClick={() => run(() => saveDeviceConfig(org, deviceId, "settings", doc), t("lns.panel.saved"))}>
          {t("common.save")}
        </Button>
        <Button
          size="sm"
          disabled={!d.canSend || busy || !cfg}
          onClick={() =>
            run(async () => {
              const r = await applySettings(org, deviceId);
              if (r.upToDate) throw new Error(t("lns.panel.upToDate"));
            }, t("lns.panel.applying"))
          }
        >
          {t("lns.panel.apply")}
        </Button>
      </div>
    </div>
  );
}

function ListField({ field, rows, onChange }: { field: Extract<SettingsField, { type: "list" }>; rows: Record<string, unknown>[]; onChange: (r: Record<string, unknown>[]) => void }) {
  const nextKey = () => {
    const used = new Set(rows.map((r) => r[field.key] as number));
    let k = 1;
    while (used.has(k)) k++;
    return k;
  };
  return (
    <div className="space-y-1">
      <div className="text-sm text-muted-foreground">{field.label}</div>
      <div className="overflow-x-auto rounded border">
        <table className="w-full text-xs">
          <thead className="bg-muted/50 text-left text-muted-foreground">
            <tr>
              {field.item.map((p) => (
                <th key={p.name} className="px-2 py-1 font-medium">
                  {p.label}
                </th>
              ))}
              <th />
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={i} className="border-t">
                {field.item.map((p) => (
                  <td key={p.name} className="px-2 py-1">
                    {p.type === "enum" ? (
                      <select className={input} value={String(r[p.name] ?? "")} onChange={(e) => onChange(rows.map((x, j) => (j === i ? { ...x, [p.name]: Number(e.target.value) } : x)))}>
                        {p.options.map((o) => (
                          <option key={o.value} value={o.value}>
                            {o.label}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <input
                        type="number"
                        className={`${input} w-24`}
                        min={p.min}
                        max={p.max}
                        value={String(r[p.name] ?? "")}
                        onChange={(e) => onChange(rows.map((x, j) => (j === i ? { ...x, [p.name]: Number(e.target.value) } : x)))}
                      />
                    )}
                  </td>
                ))}
                <td className="px-2 py-1 text-right">
                  <Button size="sm" variant="ghost" onClick={() => onChange(rows.filter((_, j) => j !== i))}>
                    {t("common.remove")}
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {rows.length < field.maxItems && (
        <Button size="sm" variant="ghost" onClick={() => onChange([...rows, { ...defaults(field.item), [field.key]: nextKey() }])}>
          + {t("common.add")}
        </Button>
      )}
    </div>
  );
}

function AutomationTab({ org, deviceId, d, busy, run }: Ctx) {
  const actions = useMemo(() => {
    const list: { key: string; label: string; action: ScheduleAction }[] = d.commands.filter((c) => !c.params.length).map((c) => ({ key: `c:${c.name}`, label: c.label, action: { kind: "command", command: c.name } }));
    if (d.measurements) list.push({ key: "rotation", label: t("lns.panel.actionRotation"), action: { kind: "rotation" } });
    if (d.settingsFields) list.push({ key: "settings", label: t("lns.panel.actionSettings"), action: { kind: "settings" } });
    return list;
  }, [d]);
  const [form, setForm] = useState<{ label: string; cron: string; action: string }>({ label: "", cron: CRON_PRESETS[0].cron, action: actions[0]?.key ?? "" });
  const actionLabel = (a: ScheduleAction) =>
    a.kind === "command" ? (d.commands.find((c) => c.name === a.command)?.label ?? a.command) : a.kind === "rotation" ? t("lns.panel.actionRotation") : t("lns.panel.actionSettings");

  return (
    <div className="space-y-3">
      <p className="text-xs text-muted-foreground">{t("lns.panel.automationHelp")}</p>
      {d.schedules.length > 0 && (
        <ul className="space-y-1 text-sm">
          {d.schedules.map((s) => (
            <li key={s.id} className="flex flex-wrap items-center gap-2 rounded border px-2 py-1">
              <input type="checkbox" checked={s.enabled} disabled={!d.canSend || busy} onChange={(e) => run(() => updateSchedule(org, s.id, { enabled: e.target.checked }), t("lns.panel.saved"))} aria-label={t("lns.panel.enabled")} />
              <span className="font-medium">{s.label}</span>
              <span className="font-mono text-xs text-muted-foreground">{s.cron}</span>
              <span className="text-xs">→ {actionLabel(s.action)}</span>
              <span className="text-xs text-muted-foreground">{s.nextRunAt ? t("lns.panel.nextRun", { when: fmtDateTime(s.nextRunAt) }) : ""}</span>
              <Button size="sm" variant="ghost" className="ml-auto" disabled={!d.canSend || busy} onClick={() => window.confirm(t("lns.panel.deleteSchedule")) && run(() => deleteSchedule(org, s.id), t("lns.panel.saved"))}>
                {t("common.delete")}
              </Button>
            </li>
          ))}
        </ul>
      )}
      {d.canSend && actions.length > 0 && (
        <form
          className="flex flex-wrap items-end gap-2 rounded border p-3"
          onSubmit={(e) => {
            e.preventDefault();
            const a = actions.find((x) => x.key === form.action)!;
            void run(() => createSchedule(org, { label: form.label || a.label, cron: form.cron, action: a.action, deviceId }), t("lns.panel.scheduleCreated"));
            setForm((f) => ({ ...f, label: "" }));
          }}
        >
          <label className="flex flex-col gap-0.5 text-xs text-muted-foreground">
            {t("lns.panel.action")}
            <select className={input} value={form.action} onChange={(e) => setForm({ ...form, action: e.target.value })}>
              {actions.map((a) => (
                <option key={a.key} value={a.key}>
                  {a.label}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-0.5 text-xs text-muted-foreground">
            {t("lns.panel.when")}
            <select className={input} value={CRON_PRESETS.some((p) => p.cron === form.cron) ? form.cron : "custom"} onChange={(e) => setForm({ ...form, cron: e.target.value === "custom" ? "0 8 * * *" : e.target.value })}>
              {CRON_PRESETS.map((p) => (
                <option key={p.cron} value={p.cron}>
                  {t(`lns.panel.presets.${p.key}`)}
                </option>
              ))}
              <option value="custom">{t("lns.panel.presets.custom")}</option>
            </select>
          </label>
          <label className="flex flex-col gap-0.5 text-xs text-muted-foreground">
            cron
            <input className={`${input} w-32 font-mono`} value={form.cron} onChange={(e) => setForm({ ...form, cron: e.target.value })} aria-label="cron" />
          </label>
          <label className="flex flex-col gap-0.5 text-xs text-muted-foreground">
            {t("lns.panel.label")}
            <input className={`${input} w-48`} value={form.label} placeholder={actions.find((a) => a.key === form.action)?.label} onChange={(e) => setForm({ ...form, label: e.target.value })} />
          </label>
          <Button size="sm" type="submit" disabled={busy}>
            {t("lns.panel.addSchedule")}
          </Button>
        </form>
      )}
      <p className="text-xs text-muted-foreground">{t("lns.panel.alertHint")}</p>
    </div>
  );
}

function HistoryTab({ org, d, busy, run }: Ctx) {
  return (
    <div className="space-y-3">
      <div>
        <h4 className="mb-1 text-xs font-medium text-muted-foreground">{t("lns.panel.jobs")}</h4>
        {d.jobs.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t("common.none")}</p>
        ) : (
          <ul className="space-y-1 text-xs">
            {d.jobs.map((j) => (
              <li key={j.id} className="flex flex-wrap items-center gap-2">
                <span className={`rounded px-1.5 py-0.5 ${JOB_CLASS[j.status]}`}>{t(`lns.panel.job.${j.status}`)}</span>
                <span className="font-medium">{j.label}</span>
                {j.steps.length > 1 && <span className="text-muted-foreground">{t("lns.panel.stepOf", { step: Math.min(j.step + 1, j.steps.length), steps: j.steps.length })}</span>}
                {j.cycles > 0 && <span className="text-muted-foreground">{t("lns.panel.cycles", { n: j.cycles })}</span>}
                <span className="text-muted-foreground">{["manual", "schedule", "alert"].includes(j.source) ? t(`lns.panel.source.${j.source as "manual" | "schedule" | "alert"}`) : j.source}</span>
                <span className="text-muted-foreground">{fmtDateTime(j.updatedAt)}</span>
                {j.error && <span className="text-destructive">{j.error}</span>}
                {j.status === "running" && d.canSend && (
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => run(() => cancelCommandJob(org, j.id), t("lns.panel.cancelled"))}>
                    {t("common.cancel")}
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
      <div>
        <h4 className="mb-1 text-xs font-medium text-muted-foreground">{t("lns.cmd.recent")}</h4>
        {d.recent.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t("common.none")}</p>
        ) : (
          <ul className="space-y-1 text-xs">
            {d.recent.map((r) => (
              <li key={r.id} className="flex flex-wrap items-center gap-2">
                <span className="text-muted-foreground">{fmtDateTime(r.createdAt)}</span>
                <span className="font-medium">{r.command}</span>
                <span className={`rounded px-1.5 py-0.5 ${DL_CLASS[r.status]}`}>{t(`lns.cmd.status.${r.status}`)}</span>
                {r.error && <span className="truncate text-destructive" title={r.error}>{r.error}</span>}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
