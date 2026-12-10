import { useMemo, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { deviceCommandsQuery } from "@/lib/lns";
import { Activity, History as HistoryIcon, MonitorOff, Server } from "lucide-react";
import { Button } from "@/components/ui/button";
import { adminCall } from "@/lib/admin-api";
import { AGGREGATES, OPERATORS, SEVERITIES, SITE_CHECKS, windowLabel, type AlertDevice,
  type AlertGroup, type AlertPlayer, type AlertRule, type AlertSite, type SiteCheck } from "@/lib/alerts";
import { locale, t } from "@/i18n";

// Create/edit one alert rule, in three steps: what to watch, when to alert, who to tell.
const WINDOWS = [15, 60, 360, 1440, 10080, 43200];
const CHECKS = [5, 15, 60, 1440];
const OFFLINE_FOR = [5, 15, 30, 60, 240, 1440];
const MODE_ICON = { live: Activity, query: HistoryIcon, agent_offline: MonitorOff, site: Server } as const;
const base = "rounded border bg-background px-2 py-1.5 text-sm";
const input = `w-full ${base}`;

function Step({ n, title, children }: { n: number; title: string; children: ReactNode }) {
  return (
    <fieldset className="rounded-lg border p-4">
      <legend className="flex items-center gap-2 px-1 text-sm font-semibold">
        <span className="flex size-5 items-center justify-center rounded-full bg-primary text-xs text-primary-foreground">{n}</span>
        {title}
      </legend>
      <div className="grid gap-3 sm:grid-cols-2">{children}</div>
    </fieldset>
  );
}
function Field({ label, hint, children, wide }: { label: string; hint?: string; children: ReactNode; wide?: boolean }) {
  return (
    <label className={`flex flex-col gap-1 text-sm ${wide ? "sm:col-span-2" : ""}`}>
      <span className="text-xs font-medium text-muted-foreground">{label}</span>
      {children}
      {hint && <span className="text-xs text-muted-foreground">{hint}</span>}
    </label>
  );
}

export function RuleForm({ org, devices, players, groups, sites = [], rule, onDone }: { org: string; devices: AlertDevice[]; players: AlertPlayer[]; groups: AlertGroup[]; sites?: AlertSite[]; rule: AlertRule | null; onDone: () => void }) {
  const queryClient = useQueryClient();
  const [f, setF] = useState({
    name: rule?.name ?? "",
    mode: rule?.mode ?? ("live" as AlertRule["mode"]),
    deviceId: rule?.deviceId ?? "",
    // D58: watch one device, or a group (fires when any member meets the condition).
    target: (rule?.groupId ? "group" : "device") as "device" | "group",
    groupId: rule?.groupId ?? "",
    playerId: rule?.playerId ?? "",
    siteId: rule?.siteId ?? "",
    siteCheck: (rule?.siteCheck ?? "offline") as SiteCheck,
    sensorId: rule?.sensorId ?? "",
    sensorType: rule?.sensorType ?? "",
    aggregate: rule?.aggregate === "last" ? "avg" : (rule?.aggregate ?? "avg"),
    windowMinutes: rule?.windowMinutes ?? 60,
    compareTo: rule?.compareTo ?? ("threshold" as AlertRule["compareTo"]),
    operator: rule?.operator ?? (">" as AlertRule["operator"]),
    threshold: rule ? String(rule.threshold) : "",
    checkEveryMinutes: rule?.checkEveryMinutes ?? 15,
    cooldownMinutes: rule?.cooldownMinutes ?? 30,
    severity: rule?.severity ?? ("warning" as AlertRule["severity"]),
    notifyInApp: rule?.notifyInApp ?? true,
    emails: rule?.notifyEmails.join(", ") ?? "",
    actionDeviceId: rule?.action?.deviceId ?? "",
    actionCommand: rule?.action?.command ?? "",
  });
  const [deviceFilter, setDeviceFilter] = useState("");
  const [error, setError] = useState<string | null>(null);
  const set = <K extends keyof typeof f>(k: K, v: (typeof f)[K]) => setF((x) => ({ ...x, [k]: v }));

  const shownDevices = useMemo(() => {
    const q = deviceFilter.trim().toLowerCase();
    const list = q ? devices.filter((d) => d.label.toLowerCase().includes(q) || d.sensors.some((s) => s.label.toLowerCase().includes(q))) : devices;
    return list.filter((d) => d.sensors.length > 0);
  }, [devices, deviceFilter]);
  const device = devices.find((d) => d.id === f.deviceId);
  // A group's members are resolved by the server; offer every sensor type the org has.
  const allTypes = useMemo(() => [...new Set(devices.flatMap((d) => d.sensors.map((s) => s.type)))].sort(), [devices]);
  const byGroup = f.target === "group";

  const save = useMutation({
    mutationFn: async () => {
      const emails = f.emails.split(/[\s,;]+/).map((e) => e.trim()).filter(Boolean);
      if (f.mode === "site") {
        const body = {
          name: f.name,
          mode: f.mode,
          siteId: f.siteId || null,
          siteCheck: f.siteCheck,
          windowMinutes: f.windowMinutes,
          operator: ">" as const,
          threshold: f.siteCheck === "disk" ? Number(f.threshold.replace(",", ".")) || 90 : 0,
          severity: f.severity,
          cooldownMinutes: f.cooldownMinutes,
          notifyInApp: f.notifyInApp,
          notifyEmails: emails,
          locale,
        };
        return rule ? adminCall("PATCH", `/api/orgs/${org}/alerts/rules/${rule.id}`, body) : adminCall("POST", `/api/orgs/${org}/alerts/rules`, body);
      }
      if (f.mode === "agent_offline") {
        const body = {
          name: f.name,
          mode: f.mode,
          playerId: f.playerId || null,
          windowMinutes: f.windowMinutes,
          operator: ">" as const,
          threshold: 0,
          severity: f.severity,
          cooldownMinutes: f.cooldownMinutes,
          notifyInApp: f.notifyInApp,
          notifyEmails: emails,
          locale,
        };
        return rule ? adminCall("PATCH", `/api/orgs/${org}/alerts/rules/${rule.id}`, body) : adminCall("POST", `/api/orgs/${org}/alerts/rules`, body);
      }
      const threshold = Number(f.threshold.replace(",", "."));
      if (!Number.isFinite(threshold)) throw new Error(t("alerts.form.badThreshold"));
      const body = {
        name: f.name,
        mode: f.mode,
        ...(byGroup ? { groupId: f.groupId, deviceId: null, sensorId: null } : { deviceId: f.deviceId, sensorId: f.sensorId || null, groupId: null }),
        sensorType: f.sensorType,
        operator: f.operator,
        threshold,
        severity: f.severity,
        cooldownMinutes: f.cooldownMinutes,
        notifyInApp: f.notifyInApp,
        notifyEmails: emails,
        action: f.actionDeviceId && f.actionCommand ? { kind: "command" as const, deviceId: f.actionDeviceId, command: f.actionCommand } : null,
        locale,
        ...(f.mode === "query" ? { aggregate: f.aggregate, windowMinutes: f.windowMinutes, compareTo: f.compareTo, checkEveryMinutes: f.checkEveryMinutes } : {}),
      };
      return rule ? adminCall("PATCH", `/api/orgs/${org}/alerts/rules/${rule.id}`, body) : adminCall("POST", `/api/orgs/${org}/alerts/rules`, body);
    },
    onMutate: () => setError(null),
    onError: (e) => setError(e instanceof Error ? e.message : String(e)),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["alerts", org] });
      onDone();
    },
  });

  const siteRule = f.mode === "site";
  const offline = f.mode === "agent_offline" || siteRule;
  const valid = offline ? !!f.name.trim() : f.name.trim() && (byGroup ? f.groupId : f.deviceId) && f.sensorType && f.threshold.trim();
  // Player alerts: org owners/admins (the API only lists players to them), when the org has players.
  const modes = [
    "live",
    "query",
    ...(players.length || rule?.mode === "agent_offline" ? ["agent_offline"] : []),
    ...(sites.length || rule?.mode === "site" ? ["site"] : []),
  ] as AlertRule["mode"][];
  const unit = f.mode === "query" && f.compareTo === "previous_window" ? "%" : "";

  return (
    <form
      className="flex flex-col gap-4 rounded-xl border bg-card p-4 shadow-xs"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate();
      }}
    >
      <h2 className="font-semibold">{rule ? t("alerts.form.editTitle") : t("alerts.newRule")}</h2>

      <div className={`grid gap-3 ${modes.length === 4 ? "sm:grid-cols-2 lg:grid-cols-4" : modes.length === 3 ? "sm:grid-cols-3" : "sm:grid-cols-2"}`}>
        {modes.map((m) => (
          <button
            key={m}
            type="button"
            onClick={() => setF((x) => ({ ...x, mode: m, ...((m === "agent_offline" || m === "site") && !OFFLINE_FOR.includes(x.windowMinutes) ? { windowMinutes: 15 } : {}) }))}
            className={`flex items-start gap-3 rounded-lg border p-3 text-left transition-colors ${f.mode === m ? "border-primary bg-accent/50" : "hover:bg-muted/50"}`}
          >
            {(() => {
              const Icon = MODE_ICON[m];
              return <Icon className="mt-0.5 size-5 shrink-0 text-primary" />;
            })()}
            <span>
              <span className="block text-sm font-medium">{t(`alerts.mode.${m}`)}</span>
              <span className="block text-xs text-muted-foreground">{t(`alerts.form.modeHelp.${m}`)}</span>
            </span>
          </button>
        ))}
      </div>

      <Step n={1} title={t("alerts.form.what")}>
        <Field label={t("alerts.form.name")} wide>
          <input required value={f.name} onChange={(e) => set("name", e.target.value)} placeholder={t("alerts.form.namePlaceholder")} className={input} maxLength={120} />
        </Field>
        {siteRule ? (
          <>
            <Field label={t("alerts.form.site")}>
              <select value={f.siteId} onChange={(e) => set("siteId", e.target.value)} className={input}>
                <option value="">{t("alerts.form.anySite")}</option>
                {sites.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
            </Field>
            <Field label={t("alerts.form.siteCheck")}>
              <select value={f.siteCheck} onChange={(e) => setF((x) => ({ ...x, siteCheck: e.target.value as SiteCheck, ...(e.target.value === "disk" && !x.threshold ? { threshold: "90" } : {}) }))} className={input}>
                {SITE_CHECKS.map((c) => (
                  <option key={c} value={c}>
                    {t(`alerts.siteCheck.${c}`)}
                  </option>
                ))}
              </select>
            </Field>
          </>
        ) : offline ? (
          <Field label={t("alerts.form.player")} wide>
            <select value={f.playerId} onChange={(e) => set("playerId", e.target.value)} className={input}>
              <option value="">{t("alerts.form.anyPlayer")}</option>
              {players.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </Field>
        ) : (
        <>
        {groups.length > 0 && (
          <div className="flex gap-1 rounded-lg border p-1 text-sm">
            {(["device", "group"] as const).map((k) => (
              <button key={k} type="button" onClick={() => setF((x) => ({ ...x, target: k, sensorId: "", sensorType: "" }))} className={`flex-1 rounded-md px-3 py-1 ${f.target === k ? "bg-primary text-primary-foreground" : "hover:bg-muted"}`}>
                {t(`alerts.form.target.${k}`)}
              </button>
            ))}
          </div>
        )}
        {byGroup ? (
          <>
            <Field label={t("alerts.form.group")} hint={t("alerts.form.groupHint")}>
              <select required value={f.groupId} onChange={(e) => set("groupId", e.target.value)} className={input}>
                <option value="">—</option>
                {groups.map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.name} · {t(`groups.kind.${g.kind}`)}
                  </option>
                ))}
              </select>
            </Field>
            <Field label={t("alerts.form.sensorType")}>
              <select required value={f.sensorType} onChange={(e) => set("sensorType", e.target.value)} className={input} size={6}>
                {allTypes.map((ty) => (
                  <option key={ty} value={ty}>{ty}</option>
                ))}
              </select>
            </Field>
          </>
        ) : (
        <>
        <Field label={t("alerts.form.device")}>
          <input value={deviceFilter} onChange={(e) => setDeviceFilter(e.target.value)} placeholder={t("common.search")} className={`${input} mb-1`} />
          <select
            required
            value={f.deviceId}
            onChange={(e) => setF((x) => ({ ...x, deviceId: e.target.value, sensorId: "", sensorType: "" }))}
            className={input}
            size={5}
          >
            {shownDevices.map((d) => (
              <option key={d.id} value={d.id}>{d.label}</option>
            ))}
          </select>
        </Field>
        <Field label={t("alerts.form.sensor")} hint={t("alerts.form.sensorHint")}>
          <select
            required
            value={f.sensorId}
            disabled={!device}
            onChange={(e) => {
              const s = device?.sensors.find((x) => x.id === e.target.value);
              setF((x) => ({ ...x, sensorId: s?.id ?? "", sensorType: s?.type ?? "" }));
            }}
            className={input}
            size={6}
          >
            {device?.sensors.map((s) => (
              <option key={s.id} value={s.id}>{s.label}</option>
            ))}
          </select>
        </Field>
        </>
        )}
        </>
        )}
      </Step>

      <Step n={2} title={t("alerts.form.when")}>
        {f.mode === "query" && (
          <>
            <Field label={t("alerts.form.aggregate")}>
              <select value={f.aggregate} onChange={(e) => set("aggregate", e.target.value as typeof f.aggregate)} className={input}>
                {AGGREGATES.map((a) => (
                  <option key={a} value={a}>{t(`alerts.agg.${a}`)}</option>
                ))}
              </select>
            </Field>
            <Field label={t("alerts.form.window")}>
              <select value={f.windowMinutes} onChange={(e) => set("windowMinutes", Number(e.target.value))} className={input}>
                {[...new Set([...WINDOWS, f.windowMinutes])].sort((a, b) => a - b).map((w) => (
                  <option key={w} value={w}>{windowLabel(w)}</option>
                ))}
              </select>
            </Field>
            <Field label={t("alerts.form.compareTo")} wide>
              <select value={f.compareTo} onChange={(e) => set("compareTo", e.target.value as typeof f.compareTo)} className={input}>
                <option value="threshold">{t("alerts.form.compareThreshold")}</option>
                <option value="previous_window">{t("alerts.form.comparePrevious")}</option>
              </select>
            </Field>
          </>
        )}
        {siteRule && f.siteCheck === "disk" && (
          <Field label={t("alerts.form.diskAt")}>
            <input inputMode="decimal" value={f.threshold} onChange={(e) => set("threshold", e.target.value)} placeholder="90" className={input} />
          </Field>
        )}
        {offline && !(siteRule && (f.siteCheck === "disk" || f.siteCheck === "drift")) && (
          <Field label={siteRule ? t(`alerts.form.siteFor.${f.siteCheck === "update_failed" ? "update_failed" : f.siteCheck === "backlog" ? "backlog" : "offline"}`) : t("alerts.form.offlineFor")} hint={siteRule ? undefined : t("alerts.form.offlineHint")}>
            <select value={f.windowMinutes} onChange={(e) => set("windowMinutes", Number(e.target.value))} className={input}>
              {[...new Set([...OFFLINE_FOR, f.windowMinutes])].sort((a, b) => a - b).map((w) => (
                <option key={w} value={w}>{windowLabel(w)}</option>
              ))}
            </select>
          </Field>
        )}
        {!offline && (
        <Field label={t("alerts.form.condition")} hint={f.sensorType ? t("alerts.form.conditionHint", { type: f.sensorType }) : undefined}>
          <div className="flex gap-2">
            <select value={f.operator} onChange={(e) => set("operator", e.target.value as typeof f.operator)} className={`${base} w-20 shrink-0`}>
              {OPERATORS.map((o) => (
                <option key={o} value={o}>{o}</option>
              ))}
            </select>
            <input required inputMode="decimal" value={f.threshold} onChange={(e) => set("threshold", e.target.value)} placeholder="30" className={input} />
            {unit && <span className="self-center text-sm text-muted-foreground">{unit}</span>}
          </div>
        </Field>
        )}
        {f.mode === "query" && (
          <Field label={t("alerts.form.checkEvery")}>
            <select value={f.checkEveryMinutes} onChange={(e) => set("checkEveryMinutes", Number(e.target.value))} className={input}>
              {[...new Set([...CHECKS, f.checkEveryMinutes])].sort((a, b) => a - b).map((w) => (
                <option key={w} value={w}>{windowLabel(w)}</option>
              ))}
            </select>
          </Field>
        )}
        <Field label={t("alerts.severityLabel")}>
          <select value={f.severity} onChange={(e) => set("severity", e.target.value as typeof f.severity)} className={input}>
            {SEVERITIES.map((s) => (
              <option key={s} value={s}>{t(`alerts.severity.${s}`)}</option>
            ))}
          </select>
        </Field>
        <Field label={t("alerts.form.cooldown")} hint={t("alerts.form.cooldownHint")}>
          <input type="number" min={0} max={10080} value={f.cooldownMinutes} onChange={(e) => set("cooldownMinutes", Number(e.target.value))} className={input} />
        </Field>
      </Step>

      <Step n={3} title={t("alerts.form.who")}>
        <label className="flex items-center gap-2 text-sm sm:col-span-2">
          <input type="checkbox" checked={f.notifyInApp} onChange={(e) => set("notifyInApp", e.target.checked)} /> {t("alerts.form.inApp")}
        </label>
        <Field label={t("alerts.form.emails")} hint={t("alerts.form.emailsHint")} wide>
          <input value={f.emails} onChange={(e) => set("emails", e.target.value)} placeholder="ops@example.com, manager@example.com" className={input} />
        </Field>
      </Step>

      {!offline && (
        <Step n={4} title={t("alerts.form.then")}>
          <ActionPicker org={org} devices={devices} deviceId={f.actionDeviceId} command={f.actionCommand} onChange={(deviceId, command) => setF((x) => ({ ...x, actionDeviceId: deviceId, actionCommand: command }))} />
        </Step>
      )}

      {error && <p className="text-sm text-destructive">{error}</p>}
      <div className="flex gap-2">
        <Button type="submit" disabled={!valid || save.isPending}>{rule ? t("common.save") : t("alerts.form.create")}</Button>
        <Button type="button" variant="outline" onClick={onDone}>{t("common.cancel")}</Button>
      </div>
    </form>
  );
}

// Optional rule action (DECISIONS.md D33): send a device command when the rule fires. Only
// parameterless commands here; the API checks the author may command that device.
function ActionPicker({ org, devices, deviceId, command, onChange }: { org: string; devices: AlertDevice[]; deviceId: string; command: string; onChange: (deviceId: string, command: string) => void }) {
  const cmds = useQuery({ ...deviceCommandsQuery(org, deviceId), enabled: !!deviceId });
  const options = (cmds.data?.commands ?? []).filter((c) => !c.params.length);
  return (
    <>
      <Field label={t("alerts.form.actionDevice")} hint={t("alerts.form.actionHint")}>
        <select value={deviceId} onChange={(e) => onChange(e.target.value, "")} className={input}>
          <option value="">{t("alerts.form.noAction")}</option>
          {devices.map((d) => (
            <option key={d.id} value={d.id}>
              {d.label}
            </option>
          ))}
        </select>
      </Field>
      {deviceId && (
        <Field label={t("alerts.form.actionCommand")}>
          <select value={command} onChange={(e) => onChange(deviceId, e.target.value)} className={input} disabled={cmds.isPending}>
            <option value="">{cmds.isPending ? t("common.loading") : options.length ? "—" : t("lns.cmd.none")}</option>
            {options.map((c) => (
              <option key={c.name} value={c.name}>
                {c.label}
              </option>
            ))}
          </select>
          {cmds.data && !cmds.data.canSend && <span className="text-xs text-destructive">{cmds.data.reason ?? t("lns.cmd.noPermission")}</span>}
        </Field>
      )}
    </>
  );
}
