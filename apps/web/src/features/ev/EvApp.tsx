import { useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { BatteryCharging, Copy, Download, PlugZap, Square, Zap } from "lucide-react";
import { Button } from "@/components/ui/button";
import { evAdminQuery, evCall, evPath, evQuery, evSessionsQuery, evStatementCsv, evStatementQuery, type EvCharger, type EvData, type SmartSettings } from "@/lib/ev";
import { Link } from "@tanstack/react-router";
import { money, num } from "@/lib/energy";
import { useNow } from "@/features/can2/use-now";
import { cn } from "@/lib/utils";
import { fmtDateTime, t, type MessageKey } from "@/i18n";

// xEV Charging (DECISIONS.md D60): the org's OCPP chargers. Every member charges with their own
// tag (started here, or an RFID card a manager registered) and sees their sessions and month;
// managers add chargers (with the OCPP address and password to type into the charger), set prices
// per kWh (org, device group or charger), register RFID cards and see everyone's statement.

export type EvTab = "charge" | "history" | "statement" | "manage";
const input = "rounded border bg-background px-2 py-1.5 text-sm";

const STATUS_TONE: Record<string, string> = {
  Available: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400",
  Preparing: "bg-sky-500/15 text-sky-700 dark:text-sky-400",
  Charging: "bg-primary/15 text-primary",
  SuspendedEV: "bg-amber-500/15 text-amber-700 dark:text-amber-400",
  SuspendedEVSE: "bg-amber-500/15 text-amber-700 dark:text-amber-400",
  Finishing: "bg-sky-500/15 text-sky-700 dark:text-sky-400",
  Reserved: "bg-violet-500/15 text-violet-700 dark:text-violet-400",
  Unavailable: "bg-muted text-muted-foreground",
  Faulted: "bg-destructive/15 text-destructive",
};
const KNOWN = ["Available", "Preparing", "Charging", "SuspendedEV", "SuspendedEVSE", "Finishing", "Reserved", "Unavailable", "Faulted", "Unknown"];
const statusLabel = (s: string) => (KNOWN.includes(s) ? t(`ev.status.${s}` as MessageKey) : s);

function thisMonth() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

function Card({ title, aside, children }: { title: ReactNode; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className="rounded-xl border bg-card p-4 shadow-xs">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold">{title}</h2>
        {aside}
      </div>
      {children}
    </section>
  );
}

function duration(from: string, now: number) {
  const m = Math.max(0, Math.round((now - Date.parse(from)) / 60_000));
  return m < 60 ? t("ev.minutes", { n: m }) : t("ev.hours", { h: Math.floor(m / 60), m: m % 60 });
}

export function EvApp({ org, tab, go }: { org: string; tab: EvTab; go: (tab: EvTab) => void }) {
  const q = useQuery(evQuery(org));
  const d = q.data;
  const tabs: EvTab[] = d?.canManage ? ["charge", "history", "statement", "manage"] : ["charge", "history"];
  const current = tabs.includes(tab) ? tab : "charge";
  return (
    <main className="mx-auto w-full max-w-[110rem] space-y-4 p-4">
      <div className="flex flex-wrap items-center gap-3">
        <PlugZap className="size-5 text-emerald-600" />
        <h1 className="text-xl font-semibold">{t("apps.ev")}</h1>
        {d && (
          <span className="rounded-full border px-3 py-1 text-sm text-muted-foreground">
            {t("ev.myMonth", { kwh: num(d.me.month.energyKwh, 1), n: d.me.month.sessions })}
            {d.me.month.cost !== null && ` · ${money(d.me.month.cost, d.chargers.find((c) => c.price)?.price?.currency ?? "BRL")}`}
          </span>
        )}
      </div>
      <nav className="flex gap-1 border-b">
        {tabs.map((k) => (
          <button key={k} type="button" onClick={() => go(k)} className={cn("-mb-px border-b-2 px-3 py-2 text-sm font-medium", k === current ? "border-primary text-foreground" : "border-transparent text-muted-foreground hover:text-foreground")}>
            {t(`ev.tabs.${k}`)}
          </button>
        ))}
      </nav>
      {!d && <p className="text-sm text-muted-foreground">{q.error ? (q.error as Error).message : t("common.loading")}</p>}
      {d && current === "charge" && <Charge org={org} d={d} />}
      {d && current === "history" && <History org={org} all={false} />}
      {d && current === "statement" && <Statement org={org} />}
      {d && current === "manage" && <Manage org={org} d={d} />}
    </main>
  );
}

// ---------------------------------------------------------------- charge
function Charge({ org, d }: { org: string; d: EvData }) {
  const qc = useQueryClient();
  const now = useNow(10_000);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const act = useMutation({
    mutationFn: (fn: () => Promise<unknown>) => fn(),
    onMutate: () => setMsg(null),
    onError: (e) => setMsg({ ok: false, text: (e as Error).message }),
    onSettled: () => void qc.invalidateQueries({ queryKey: ["ev", org] }),
  });
  if (!d.chargers.length) return <p className="rounded-xl border border-dashed p-6 text-sm text-muted-foreground">{d.canManage ? t("ev.noChargersManager") : t("ev.noChargers")}</p>;
  return (
    <>
      <p className="text-sm text-muted-foreground">{t("ev.chargeHelp")}</p>
      {msg && <p className={cn("rounded-lg px-3 py-2 text-sm", msg.ok ? "bg-emerald-500/10 text-emerald-700" : "bg-destructive/10 text-destructive")}>{msg.text}</p>}
      <div className="grid gap-3 lg:grid-cols-2 2xl:grid-cols-3">
        {d.chargers.map((c) => (
          <ChargerCard
            key={c.id}
            c={c}
            now={now}
            busy={act.isPending}
            onStart={(connectorId) =>
              act.mutate(async () => {
                await evCall("POST", `${evPath(org)}/chargers/${c.id}/start`, { connectorId });
                setMsg({ ok: true, text: t("ev.startSent") });
              })
            }
            onStop={(sessionId) =>
              act.mutate(async () => {
                await evCall("POST", `${evPath(org)}/sessions/${sessionId}/stop`);
                setMsg({ ok: true, text: t("ev.stopSent") });
              })
            }
            canManage={d.canManage}
          />
        ))}
      </div>
    </>
  );
}

function ChargerCard({ c, now, busy, onStart, onStop, canManage }: { c: EvCharger; now: number; busy: boolean; onStart: (connector: number) => void; onStop: (session: string) => void; canManage: boolean }) {
  const connectors = c.connectors.length ? c.connectors : [{ connectorId: 1, status: c.connected ? "Unknown" : "Unavailable", errorCode: null, updatedAt: "" }];
  return (
    <Card
      title={
        <span className="flex items-center gap-2">
          <span className={cn("size-2.5 rounded-full", c.connected ? "bg-emerald-500" : "bg-muted-foreground/40")} title={c.connected ? t("ev.online") : t("ev.offline")} />
          {c.name}
        </span>
      }
      aside={<span className="text-xs text-muted-foreground">{c.price ? t("ev.pricePerKwh", { price: money(c.price.pricePerKwh, c.price.currency) }) : t("ev.noPrice")}</span>}
    >
      <p className="mb-3 text-xs text-muted-foreground">
        {[c.assetName, c.vendor ? `${c.vendor} ${c.model}` : c.model].filter(Boolean).join(" · ")}
        {!c.connected && ` · ${t("ev.offlineSince", { when: c.lastSeenAt ? fmtDateTime(c.lastSeenAt) : "—" })}`}
      </p>
      {c.fault && <p className="mb-2 text-xs text-destructive">{t("ev.fault", { code: c.fault })}</p>}
      <ul className="space-y-2">
        {connectors.map((k) => {
          const s = c.sessions.find((x) => x.connectorId === k.connectorId);
          const free = ["Available", "Preparing", "Unknown"].includes(k.status) && !s;
          return (
            <li key={k.connectorId} className="rounded-lg border p-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-medium">{t("ev.connector", { n: k.connectorId })}</span>
                <span className={cn("rounded-full px-2 py-0.5 text-xs", STATUS_TONE[k.status] ?? "bg-muted text-muted-foreground")}>{statusLabel(k.status)}</span>
                {k.errorCode && <span className="text-xs text-destructive">{k.errorCode}</span>}
                <span className="ml-auto" />
                {free && c.connected && (
                  <Button size="sm" disabled={busy} onClick={() => onStart(k.connectorId)}>
                    <Zap className="size-4" /> {t("ev.start")}
                  </Button>
                )}
                {s && (s.mine || canManage) && (
                  <Button size="sm" variant="destructive" disabled={busy} onClick={() => confirm(t("ev.stopConfirm")) && onStop(s.id)}>
                    <Square className="size-4" /> {t("ev.stop")}
                  </Button>
                )}
              </div>
              {s && (
                <div className="mt-2 grid grid-cols-2 gap-2 text-sm sm:grid-cols-4">
                  <Stat label={t("ev.energy")} value={`${num(s.energyKwh, 2)} kWh`} />
                  <Stat label={t("ev.power")} value={s.powerW !== null ? `${num(s.powerW / 1000, 1)} kW` : "—"} />
                  <Stat label={t("ev.cost")} value={money(s.cost, s.currency)} />
                  <Stat label={t("ev.duration")} value={duration(s.startedAt, now)} />
                  <p className="col-span-full text-xs text-muted-foreground">
                    <BatteryCharging className="mr-1 inline size-3.5" />
                    {s.mine ? t("ev.yourSession") : s.user ? t("ev.sessionOf", { who: s.user }) : t("ev.inUse")}
                    {!s.authorized && ` · ${t("ev.notAuthorized")}`}
                    {s.limitKw !== null && ` · ${s.limitKw > 0 ? t("ev.limited", { kw: num(s.limitKw, 1) }) : t("ev.paused")}`}
                  </p>
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </Card>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="font-semibold tabular-nums">{value}</p>
    </div>
  );
}

function MonthPicker({ month, onChange }: { month: string; onChange: (m: string) => void }) {
  return <input type="month" value={month} onChange={(e) => e.target.value && onChange(e.target.value)} className={input} />;
}

// ---------------------------------------------------------------- history (my sessions; managers: all)
function History({ org, all }: { org: string; all: boolean }) {
  const [month, setMonth] = useState(thisMonth());
  const q = useQuery(evSessionsQuery(org, month, all));
  const rows = q.data?.sessions ?? [];
  const totalKwh = rows.reduce((s, r) => s + r.energyKwh, 0);
  const totalCost = rows.reduce((s, r) => s + (r.cost ?? 0), 0);
  const currency = rows.find((r) => r.currency)?.currency ?? "BRL";
  return (
    <Card title={all ? t("ev.allSessions") : t("ev.mySessions")} aside={<MonthPicker month={month} onChange={setMonth} />}>
      <div className="mb-3 flex flex-wrap gap-6">
        <Stat label={t("ev.sessions")} value={String(rows.length)} />
        <Stat label={t("ev.energy")} value={`${num(totalKwh, 2)} kWh`} />
        <Stat label={t("ev.cost")} value={money(totalCost, currency)} />
      </div>
      {!rows.length && <p className="text-sm text-muted-foreground">{q.isPending ? t("common.loading") : t("ev.noSessions")}</p>}
      {rows.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="text-left text-xs text-muted-foreground">
              <tr>
                <th className="py-1 pr-3">{t("ev.when")}</th>
                <th className="py-1 pr-3">{t("ev.charger")}</th>
                {all && <th className="py-1 pr-3">{t("ev.user")}</th>}
                <th className="py-1 pr-3 text-right">kWh</th>
                <th className="py-1 pr-3 text-right">{t("ev.price")}</th>
                <th className="py-1 pr-3 text-right">{t("ev.cost")}</th>
                <th className="py-1">{t("ev.state")}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id} className="border-t">
                  <td className="py-1.5 pr-3 whitespace-nowrap">{fmtDateTime(r.startedAt)}</td>
                  <td className="py-1.5 pr-3">{r.charger} · {r.connectorId}</td>
                  {all && <td className="py-1.5 pr-3">{r.user ?? (r.idTag ? t("ev.unknownTag", { tag: r.idTag }) : "—")}</td>}
                  <td className="py-1.5 pr-3 text-right tabular-nums">{num(r.energyKwh, 2)}</td>
                  <td className="py-1.5 pr-3 text-right tabular-nums">{r.pricePerKwh !== null ? money(r.pricePerKwh, r.currency) : "—"}</td>
                  <td className="py-1.5 pr-3 text-right tabular-nums">{money(r.cost, r.currency)}</td>
                  <td className="py-1.5 text-xs text-muted-foreground">{r.status === "active" ? t("ev.charging") : (r.stopReason ?? t("ev.done"))}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------- statement (managers)
function Statement({ org }: { org: string }) {
  const [month, setMonth] = useState(thisMonth());
  const q = useQuery(evStatementQuery(org, month));
  const s = q.data;
  const currency = s?.users.find((u) => u.currency)?.currency ?? "BRL";
  return (
    <div className="space-y-3">
      <Card
        title={t("ev.statementTitle", { month })}
        aside={
          <div className="flex items-center gap-2">
            <MonthPicker month={month} onChange={setMonth} />
            <a href={evStatementCsv(org, month)} className="inline-flex items-center gap-1 rounded-md border px-2 py-1.5 text-sm hover:bg-muted">
              <Download className="size-4" /> CSV
            </a>
            <Link to="/$org/reports" params={{ org }} search={{ template: "ev" } as never} className="inline-flex items-center gap-1 rounded-md border px-2 py-1.5 text-sm hover:bg-muted">
              {t("ev.pdfReport")}
            </Link>
          </div>
        }
      >
        {!s && <p className="text-sm text-muted-foreground">{t("common.loading")}</p>}
        {s && !s.users.length && <p className="text-sm text-muted-foreground">{t("ev.noSessions")}</p>}
        {s && s.users.length > 0 && (
          <table className="w-full text-sm">
            <thead className="text-left text-xs text-muted-foreground">
              <tr>
                <th className="py-1 pr-3">{t("ev.user")}</th>
                <th className="py-1 pr-3 text-right">{t("ev.sessions")}</th>
                <th className="py-1 pr-3 text-right">kWh</th>
                <th className="py-1 text-right">{t("ev.cost")}</th>
              </tr>
            </thead>
            <tbody>
              {s.users.map((u, i) => (
                <tr key={i} className="border-t">
                  <td className="py-1.5 pr-3">
                    {u.user ?? t("ev.unknownTag", { tag: u.unknownTag ?? "?" })} {u.email && <span className="text-xs text-muted-foreground">{u.email}</span>}
                  </td>
                  <td className="py-1.5 pr-3 text-right tabular-nums">{u.sessions}</td>
                  <td className="py-1.5 pr-3 text-right tabular-nums">{num(u.energyKwh, 2)}</td>
                  <td className="py-1.5 text-right tabular-nums">{money(u.cost, u.currency)}</td>
                </tr>
              ))}
              <tr className="border-t font-semibold">
                <td className="py-1.5 pr-3">{t("ev.total")}</td>
                <td className="py-1.5 pr-3 text-right tabular-nums">{s.users.reduce((a, u) => a + u.sessions, 0)}</td>
                <td className="py-1.5 pr-3 text-right tabular-nums">{num(s.users.reduce((a, u) => a + u.energyKwh, 0), 2)}</td>
                <td className="py-1.5 text-right tabular-nums">{money(s.users.reduce((a, u) => a + (u.cost ?? 0), 0), currency)}</td>
              </tr>
            </tbody>
          </table>
        )}
      </Card>
      {s && s.chargers.length > 0 && (
        <Card title={t("ev.perCharger")}>
          <ul className="divide-y text-sm">
            {s.chargers.map((c) => (
              <li key={c.charger} className="flex justify-between py-1.5">
                <span>{c.charger}</span>
                <span className="tabular-nums">
                  {t("ev.chargerLine", { n: c.sessions, kwh: num(c.energyKwh, 2) })} · {money(c.cost, currency)}
                </span>
              </li>
            ))}
          </ul>
        </Card>
      )}
      <History org={org} all />
    </div>
  );
}

// ---------------------------------------------------------------- manage (managers)
function Manage({ org, d }: { org: string; d: EvData }) {
  const qc = useQueryClient();
  const admin = useQuery(evAdminQuery(org));
  const [err, setErr] = useState<string | null>(null);
  const [secret, setSecret] = useState<{ chargePointId: string; password: string; url: string } | null>(null);
  const run = useMutation({
    mutationFn: (fn: () => Promise<unknown>) => fn(),
    onMutate: () => setErr(null),
    onError: (e) => setErr((e as Error).message),
    onSettled: () => void qc.invalidateQueries({ queryKey: ["ev", org] }),
  });
  const [form, setForm] = useState({ model: "terra_ac_w22", name: "", chargePointId: "" });
  const [price, setPrice] = useState({ scope: "org" as "org" | "group" | "charger", targetId: "", pricePerKwh: "", currency: "BRL" });
  const [card, setCard] = useState({ idTag: "", userId: "", label: "" });
  const a = admin.data;
  const targetName = (scope: string, id: string | null) => (scope === "org" ? t("ev.scope.org") : scope === "charger" ? (d.chargers.find((c) => c.id === id)?.name ?? "?") : (a?.groups.find((g) => g.id === id)?.name ?? "?"));
  return (
    <div className="space-y-3">
      {err && <p className="rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive">{err}</p>}
      {secret && (
        <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-4 text-sm">
          <p className="mb-2 font-semibold">{t("ev.secretTitle")}</p>
          <dl className="grid gap-1 sm:grid-cols-[10rem_1fr]">
            <dt className="text-muted-foreground">{t("ev.ocppUrl")}</dt>
            <dd className="font-mono break-all">{secret.url}</dd>
            <dt className="text-muted-foreground">{t("ev.chargePointId")}</dt>
            <dd className="font-mono">{secret.chargePointId}</dd>
            <dt className="text-muted-foreground">{t("ev.password")}</dt>
            <dd className="flex items-center gap-2 font-mono">
              {secret.password}
              <button type="button" onClick={() => void navigator.clipboard.writeText(secret.password)} aria-label={t("ev.copy")}>
                <Copy className="size-4" />
              </button>
            </dd>
          </dl>
          <p className="mt-2 text-xs">{t("ev.secretHelp")}</p>
          <Button size="sm" variant="outline" className="mt-2" onClick={() => setSecret(null)}>
            {t("ev.secretDone")}
          </Button>
        </div>
      )}

      <Card title={t("ev.chargers")}>
        <p className="mb-3 text-sm text-muted-foreground">{t("ev.addHelp", { url: d.ocppUrl ?? "" })}</p>
        <form
          className="mb-4 flex flex-wrap gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            run.mutate(async () => {
              setSecret(await evCall("POST", `${evPath(org)}/chargers`, form));
              setForm({ ...form, name: "", chargePointId: "" });
            });
          }}
        >
          <select value={form.model} onChange={(e) => setForm({ ...form, model: e.target.value })} className={input}>
            <option value="terra_ac_w22">ABB Terra AC W22</option>
            <option value="evlunic_pro_m">ABB EVLunic Pro M</option>
            <option value="evlunic_pro_s">ABB EVLunic Pro S</option>
          </select>
          <input required maxLength={80} placeholder={t("ev.namePh")} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} className={`${input} min-w-48 flex-1`} />
          <input required maxLength={48} pattern="[A-Za-z0-9._:\-]+" placeholder={t("ev.chargePointId")} value={form.chargePointId} onChange={(e) => setForm({ ...form, chargePointId: e.target.value })} className={`${input} w-48 font-mono`} />
          <Button type="submit" size="sm" disabled={run.isPending}>{t("ev.add")}</Button>
        </form>
        <ul className="divide-y text-sm">
          {d.chargers.map((c) => (
            <li key={c.id} className="flex flex-wrap items-center gap-2 py-2">
              <span className={cn("size-2.5 rounded-full", c.connected ? "bg-emerald-500" : "bg-muted-foreground/40")} />
              <span className="font-medium">{c.name}</span>
              <span className="font-mono text-xs text-muted-foreground">{c.chargePointId}</span>
              <span className="text-xs text-muted-foreground">{[c.vendor, c.serialNumber, c.firmware && `fw ${c.firmware}`].filter(Boolean).join(" · ")}</span>
              <label className="ml-auto flex items-center gap-1 text-xs" title={t("ev.smartChargerHelp")}>
                <input type="checkbox" checked={c.smartCharging} disabled={run.isPending} onChange={(e) => run.mutate(() => evCall("PATCH", `${evPath(org)}/chargers/${c.id}`, { smartCharging: e.target.checked }))} />
                {t("ev.smartCharger")}
              </label>
              <span className="flex gap-1">
                <Button size="xs" variant="outline" disabled={run.isPending} onClick={() => confirm(t("ev.rotateConfirm")) && run.mutate(async () => setSecret(await evCall("POST", `${evPath(org)}/chargers/${c.id}/password`)))}>
                  {t("ev.newPassword")}
                </Button>
                <Button size="xs" variant="outline" disabled={run.isPending || !c.connected} onClick={() => confirm(t("ev.resetConfirm")) && run.mutate(() => evCall("POST", `${evPath(org)}/chargers/${c.id}/command`, { action: "Reset", payload: { type: "Soft" } }))}>
                  {t("ev.reset")}
                </Button>
                <Button size="xs" variant="destructive" disabled={run.isPending} onClick={() => confirm(t("ev.removeConfirm", { name: c.name })) && run.mutate(() => evCall("DELETE", `${evPath(org)}/chargers/${c.id}`))}>
                  {t("common.delete")}
                </Button>
              </span>
            </li>
          ))}
        </ul>
      </Card>

      {a && <SmartCard org={org} initial={a.smart} meters={a.meters} />}

      <Card title={t("ev.prices")}>
        <p className="mb-3 text-sm text-muted-foreground">{t("ev.pricesHelp")}</p>
        <form
          className="mb-3 flex flex-wrap gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            const v = Number(price.pricePerKwh.replace(",", "."));
            if (!Number.isFinite(v)) return setErr(t("ev.badPrice"));
            run.mutate(() => evCall("PUT", `${evPath(org)}/tariffs`, { scope: price.scope, targetId: price.scope === "org" ? null : price.targetId, pricePerKwh: v, currency: price.currency }).then(() => qc.invalidateQueries({ queryKey: ["ev", org, "admin"] })));
          }}
        >
          <select value={price.scope} onChange={(e) => setPrice({ ...price, scope: e.target.value as typeof price.scope, targetId: "" })} className={input}>
            {(["org", "group", "charger"] as const).map((s) => (
              <option key={s} value={s}>{t(`ev.scope.${s}`)}</option>
            ))}
          </select>
          {price.scope !== "org" && (
            <select required value={price.targetId} onChange={(e) => setPrice({ ...price, targetId: e.target.value })} className={`${input} min-w-48`}>
              <option value="">—</option>
              {(price.scope === "charger" ? d.chargers.map((c) => ({ id: c.id, name: c.name })) : (a?.groups ?? [])).map((x) => (
                <option key={x.id} value={x.id}>{x.name}</option>
              ))}
            </select>
          )}
          <input required inputMode="decimal" placeholder={t("ev.pricePh")} value={price.pricePerKwh} onChange={(e) => setPrice({ ...price, pricePerKwh: e.target.value })} className={`${input} w-32`} />
          <input required maxLength={3} value={price.currency} onChange={(e) => setPrice({ ...price, currency: e.target.value.toUpperCase() })} className={`${input} w-20`} />
          <Button type="submit" size="sm" disabled={run.isPending}>{t("common.save")}</Button>
        </form>
        <ul className="divide-y text-sm">
          {(a?.tariffs ?? []).map((r) => (
            <li key={r.id} className="flex items-center justify-between py-1.5">
              <span>
                {targetName(r.scope, r.targetId)} <span className="text-xs text-muted-foreground">({t(`ev.scope.${r.scope}`)})</span>
              </span>
              <span className="flex items-center gap-3">
                <span className="tabular-nums">{t("ev.pricePerKwh", { price: money(r.pricePerKwh, r.currency) })}</span>
                <Button size="xs" variant="ghost" onClick={() => run.mutate(() => evCall("DELETE", `${evPath(org)}/tariffs/${r.id}`).then(() => qc.invalidateQueries({ queryKey: ["ev", org, "admin"] })))}>
                  {t("common.remove")}
                </Button>
              </span>
            </li>
          ))}
        </ul>
      </Card>

      <Card title={t("ev.cards")}>
        <p className="mb-3 text-sm text-muted-foreground">{t("ev.cardsHelp")}</p>
        <form
          className="mb-3 flex flex-wrap gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            run.mutate(() => evCall("POST", `${evPath(org)}/tags`, { idTag: card.idTag, userId: card.userId, label: card.label || undefined }).then(() => (setCard({ idTag: "", userId: "", label: "" }), qc.invalidateQueries({ queryKey: ["ev", org, "admin"] }))));
          }}
        >
          <input required maxLength={20} pattern="[A-Za-z0-9]+" placeholder={t("ev.cardId")} value={card.idTag} onChange={(e) => setCard({ ...card, idTag: e.target.value })} className={`${input} w-48 font-mono`} />
          <select required value={card.userId} onChange={(e) => setCard({ ...card, userId: e.target.value })} className={`${input} min-w-56`}>
            <option value="">{t("ev.pickMember")}</option>
            {(a?.members ?? []).map((m) => (
              <option key={m.id} value={m.id}>{m.name} · {m.email}</option>
            ))}
          </select>
          <input maxLength={60} placeholder={t("ev.cardLabel")} value={card.label} onChange={(e) => setCard({ ...card, label: e.target.value })} className={`${input} w-40`} />
          <Button type="submit" size="sm" disabled={run.isPending}>{t("ev.addCard")}</Button>
        </form>
        <ul className="divide-y text-sm">
          {(a?.tags ?? []).map((g) => (
            <li key={g.id} className="flex flex-wrap items-center gap-2 py-1.5">
              <span className="font-mono text-xs">{g.kind === "rfid" ? g.idTag : t("ev.appTag")}</span>
              <span>{g.user ?? "—"}</span>
              {g.label && <span className="text-xs text-muted-foreground">{g.label}</span>}
              <label className="ml-auto flex items-center gap-1 text-xs">
                <input type="checkbox" checked={g.enabled} onChange={(e) => run.mutate(() => evCall("PATCH", `${evPath(org)}/tags/${g.id}`, { enabled: e.target.checked }).then(() => qc.invalidateQueries({ queryKey: ["ev", org, "admin"] })))} />
                {t("ev.enabled")}
              </label>
              {g.kind === "rfid" && (
                <Button size="xs" variant="ghost" onClick={() => run.mutate(() => evCall("DELETE", `${evPath(org)}/tags/${g.id}`).then(() => qc.invalidateQueries({ queryKey: ["ev", org, "admin"] })))}>
                  {t("common.remove")}
                </Button>
              )}
            </li>
          ))}
        </ul>
      </Card>
    </div>
  );
}

// Smart charging (D60): keep the site under a power limit by limiting the running sessions.
function SmartCard({ org, initial, meters }: { org: string; initial: SmartSettings; meters: { id: string; label: string }[] }) {
  const qc = useQueryClient();
  const [f, setF] = useState({ ...initial, siteLimitKw: String(initial.siteLimitKw), minKw: String(initial.minKw), maxKw: String(initial.maxKw), voltage: String(initial.voltage) });
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const save = useMutation({
    mutationFn: () => {
      const n = (v: string) => Number(v.replace(",", "."));
      const body = { enabled: f.enabled, siteLimitKw: n(f.siteLimitKw), meterDeviceId: f.meterDeviceId || null, minKw: n(f.minKw), maxKw: n(f.maxKw), phases: f.phases, voltage: n(f.voltage) };
      if ([body.siteLimitKw, body.minKw, body.maxKw, body.voltage].some((x) => !Number.isFinite(x))) throw new Error(t("ev.badNumber"));
      return evCall("PUT", `${evPath(org)}/smart`, body);
    },
    onMutate: () => setMsg(null),
    onSuccess: () => {
      setMsg({ ok: true, text: t("ev.saved") });
      void qc.invalidateQueries({ queryKey: ["ev", org] });
    },
    onError: (e) => setMsg({ ok: false, text: (e as Error).message }),
  });
  const field = (label: string, key: "siteLimitKw" | "minKw" | "maxKw" | "voltage", unit: string) => (
    <label className="flex flex-col gap-1 text-sm">
      <span className="text-xs text-muted-foreground">{label}</span>
      <span className="flex items-center gap-1">
        <input inputMode="decimal" value={f[key]} onChange={(e) => setF({ ...f, [key]: e.target.value })} className={`${input} w-24`} />
        <span className="text-xs text-muted-foreground">{unit}</span>
      </span>
    </label>
  );
  return (
    <Card title={t("ev.smartTitle")}>
      <p className="mb-3 text-sm text-muted-foreground">{t("ev.smartHelp")}</p>
      <label className="mb-3 flex items-center gap-2 text-sm">
        <input type="checkbox" checked={f.enabled} onChange={(e) => setF({ ...f, enabled: e.target.checked })} />
        {t("ev.smartOn")}
      </label>
      <div className="flex flex-wrap items-end gap-4">
        {field(t("ev.siteLimit"), "siteLimitKw", "kW")}
        <label className="flex flex-col gap-1 text-sm">
          <span className="text-xs text-muted-foreground">{t("ev.siteMeter")}</span>
          <select value={f.meterDeviceId ?? ""} onChange={(e) => setF({ ...f, meterDeviceId: e.target.value || null })} className={`${input} min-w-64`}>
            <option value="">{t("ev.noMeter")}</option>
            {meters.map((m) => (
              <option key={m.id} value={m.id}>{m.label}</option>
            ))}
          </select>
        </label>
        {field(t("ev.minPerSession"), "minKw", "kW")}
        {field(t("ev.maxPerSession"), "maxKw", "kW")}
        <label className="flex flex-col gap-1 text-sm">
          <span className="text-xs text-muted-foreground">{t("ev.phases")}</span>
          <select value={f.phases} onChange={(e) => setF({ ...f, phases: Number(e.target.value) as 1 | 3 })} className={input}>
            <option value={3}>3</option>
            <option value={1}>1</option>
          </select>
        </label>
        {field(t("ev.voltage"), "voltage", "V")}
        <Button size="sm" disabled={save.isPending} onClick={() => save.mutate()}>{t("common.save")}</Button>
      </div>
      {msg && <p className={cn("mt-2 text-xs", msg.ok ? "text-emerald-700" : "text-destructive")}>{msg.text}</p>}
    </Card>
  );
}
