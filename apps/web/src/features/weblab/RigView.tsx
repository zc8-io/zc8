import { useMemo, useState, type ReactNode } from "react";
import { ArrowDown, ArrowUp, Crown, Eye, Hand, LoaderCircle, Lock, LogOut, Plus, ShieldOff, UserMinus, Users, VideoOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import { StreamFeed } from "@/features/tvs/StreamFeed";
import type { Frame, Live, ParamSpec, RigState } from "@/lib/weblab";
import { useTicker } from "@/lib/weblab";
import { fmtNumber, fmtTime, t } from "@/i18n";
import { TankProcess } from "./TankProcess";
import { StepperProcess } from "./StepperProcess";
import { ThermalProcess } from "./ThermalProcess";
import { Trend, type TrendSpec } from "./Trend";

// One rig, live: who is in control (and the queue), the process drawing, the camera, the trend,
// the controller panel and the command log. Shared by the team app and the public link page
// (actions = null: watch only).
export type RigActions = {
  request: () => Promise<unknown>;
  leave: () => Promise<unknown>;
  command: (change: Record<string, unknown>) => Promise<unknown>;
  revoke: () => Promise<unknown>;
  extend: () => Promise<unknown>;
  grant: (sessionId: string) => Promise<unknown>;
  remove: (sessionId: string) => Promise<unknown>;
  reorder: (ids: string[]) => Promise<unknown>;
};

// What differs per kind of rig (DECISIONS.md D36): drawing, trend scales, headline readings and the
// control error. Parameters/limits come from the API (state.spec); controls are below.
type Kpi = { label: string; value: number | null | undefined; unit: string; digits?: number };
type KindUi = {
  title: string;
  Process: (p: { frame: Frame | null; params: Record<string, unknown> }) => ReactNode;
  trend: (params: Record<string, unknown>) => TrendSpec;
  showSp: (params: Record<string, unknown>) => boolean;
  kpis: (v: Record<string, number>, params: Record<string, unknown>) => Kpi[];
};
const wrap180 = (d: number) => ((((d + 180) % 360) + 360) % 360) - 180;

const KIND_UI: Record<RigState["rig"]["kind"], KindUi> = {
  tank: {
    title: t("weblab.tank.title"),
    Process: TankProcess,
    trend: () => ({ pv: "level", sp: "sp", effort: "pump", yMax: 300, effortMax: 100, pvLabel: t("weblab.tank.level"), spLabel: t("weblab.setpoint"), effortLabel: t("weblab.tank.pump"), pvUnit: "mm", effortUnit: "%" }),
    showSp: (p) => p.mode !== "manual",
    kpis: (v, p) => [
      { label: t("weblab.tank.level"), value: v.level, unit: "mm" },
      { label: t("weblab.kpi.error"), value: p.mode !== "manual" && v.level != null ? Number(p.sp) - v.level : null, unit: "mm" },
      { label: t("weblab.tank.pump"), value: v.pump, unit: "%", digits: 0 },
    ],
  },
  stepper: {
    title: t("weblab.stepper.title"),
    Process: StepperProcess,
    trend: (p) => ({ pv: "angle", sp: "target", effort: "speed", effortAbs: true, yMax: 360, effortMax: Math.max(10, Math.ceil((Number(p.rpm) || 30) * 1.2)), pvLabel: t("weblab.stepper.angle"), spLabel: t("weblab.stepper.target"), effortLabel: t("weblab.stepper.speed"), pvUnit: "°", effortUnit: "rpm" }),
    showSp: (p) => p.mode !== "speed",
    kpis: (v, p) => [
      { label: t("weblab.stepper.angle"), value: v.angle, unit: "°" },
      { label: t("weblab.kpi.error"), value: p.mode !== "speed" && v.angle != null ? wrap180(Number(p.target) - v.angle) : null, unit: "°" },
      { label: t("weblab.stepper.speed"), value: v.speed, unit: "rpm" },
    ],
  },
  thermal: {
    title: t("weblab.thermal.title"),
    Process: ThermalProcess,
    trend: () => ({ pv: "temp", sp: "sp", effort: "heater", yMax: 80, effortMax: 100, pvLabel: t("weblab.thermal.temp"), spLabel: t("weblab.setpoint"), effortLabel: t("weblab.thermal.heater"), pvUnit: "°C", effortUnit: "%" }),
    showSp: (p) => p.mode !== "manual",
    kpis: (v, p) => [
      { label: t("weblab.thermal.temp"), value: v.temp, unit: "°C" },
      { label: t("weblab.kpi.error"), value: p.mode !== "manual" && v.temp != null ? Number(p.sp) - v.temp : null, unit: "°C" },
      { label: t("weblab.thermal.heater"), value: v.heater, unit: "%", digits: 0 },
    ],
  },
};

const initials = (name?: string) =>
  (name ?? "?")
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join("");
const mmss = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
};

// sim: the rig runs on the built-in simulator (driver "sim") -- always marked, so simulated values
// are never taken for the real plant (D64). A live rig (driver "device") shows only its ESP32's data.
export function LiveBadge({ live, sim = false }: { live: Live; sim?: boolean }) {
  const cls = live === "live" ? "bg-red-500" : live === "connecting" ? "bg-amber-500" : "bg-muted-foreground/50";
  return (
    <span className="inline-flex items-center gap-1.5">
      {sim && <SimBadge />}
    <span className="inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-semibold tracking-wider" aria-live="polite">
      <span className="relative flex size-2">
        {live === "live" && <span className="absolute inline-flex size-full animate-ping rounded-full bg-red-500 opacity-60 motion-reduce:animate-none" />}
        <span className={`relative inline-flex size-2 rounded-full ${cls}`} />
      </span>
      {live === "live" ? t("weblab.live") : live === "connecting" ? t("weblab.connecting") : t("weblab.offline")}
    </span>
    </span>
  );
}

export function SimBadge() {
  return (
    <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] font-semibold text-amber-700 dark:text-amber-300" title={t("weblab.simulatedHelp")}>
      {t("weblab.simulated")}
    </span>
  );
}

function Panel({ title, aside, children, className = "" }: { title: string; aside?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={`min-w-0 rounded-xl border bg-card ${className}`}>
      <header className="flex items-center justify-between gap-2 px-4 pt-3">
        <h2 className="text-sm font-semibold">{title}</h2>
        {aside}
      </header>
      <div className="px-4 pb-4 pt-3">{children}</div>
    </section>
  );
}

function useAct() {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = (key: string, fn: () => Promise<unknown>) => {
    setBusy(key);
    setError(null);
    fn()
      .catch((e: Error) => setError(e.message))
      .finally(() => setBusy(null));
  };
  return { busy, error, run, setError };
}

// ------------------------------------------------------------------ control session bar
function LeaseBar({ s, actions, serverNow }: { s: RigState; actions: RigActions | null; serverNow: () => number }) {
  useTicker(1000);
  const { busy, error, run } = useAct();
  const me = s.me;
  const a = s.active;
  const left = a ? new Date(a.expiresAt).getTime() - serverNow() : 0;
  const total = s.rig.sessionMinutes * 60_000;
  const mine = me?.status === "active";
  const spinner = (k: string) => (busy === k ? <LoaderCircle className="size-4 animate-spin" /> : null);
  const C = 2 * Math.PI * 15;

  let who: ReactNode;
  if (!s.rig.enabled) who = <Info icon={<ShieldOff className="size-4" />} title={t("weblab.lease.off")} meta={t("weblab.lease.offHint")} />;
  else if (mine)
    who = (
      <div className="flex min-w-0 items-center gap-3">
        <svg viewBox="0 0 38 38" className="size-10 shrink-0" aria-hidden>
          <circle cx="19" cy="19" r="15" fill="none" className="stroke-border" strokeWidth="4" />
          <circle cx="19" cy="19" r="15" fill="none" className="stroke-primary" strokeWidth="4" strokeLinecap="round" strokeDasharray={C} strokeDashoffset={C * (1 - Math.max(0, Math.min(1, left / total)))} transform="rotate(-90 19 19)" />
        </svg>
        <div className="min-w-0">
          <div className="font-semibold">{t("weblab.lease.you")}</div>
          <div className="text-xs text-muted-foreground">
            <span className="font-mono tabular-nums">{mmss(left)}</span> {t("weblab.lease.left")}
            {a?.grantedBy ? ` · ${t("weblab.lease.grantedBy", { name: a.grantedBy })}` : ""}
          </div>
        </div>
      </div>
    );
  else if (a)
    who = (
      <div className="flex min-w-0 items-center gap-3">
        <span className="grid size-9 shrink-0 place-items-center rounded-full bg-primary text-xs font-semibold text-primary-foreground">{me ? initials(a.name) : <Hand className="size-4" />}</span>
        <div className="min-w-0">
          <div className="truncate font-semibold">{me ? t("weblab.lease.other", { name: a.name ?? "?" }) : t("weblab.lease.someone")}</div>
          <div className="text-xs text-muted-foreground">
            {t("weblab.lease.endsIn")} <span className="font-mono tabular-nums">{mmss(left)}</span>
          </div>
        </div>
      </div>
    );
  else who = <Info icon={<Hand className="size-4" />} title={t("weblab.lease.nobody")} meta={t("weblab.lease.nobodyHint", { n: s.rig.sessionMinutes })} />;

  return (
    <section className={`flex flex-wrap items-center justify-between gap-x-6 gap-y-3 rounded-xl border px-4 py-3 ${mine ? "border-transparent bg-accent" : "bg-card"}`} aria-live="polite">
      {who}
      <div className="flex flex-wrap items-center gap-2">
        <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <Users className="size-3.5" />
          {t("weblab.lease.waiting", { n: s.queueLength })}
          <span className="mx-1">·</span>
          <Eye className="size-3.5" />
          {t("weblab.lease.watching", { n: s.watchers })}
        </span>
        {!actions || !me ? (
          <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <Lock className="size-3.5" /> {t("weblab.lease.viewOnly")}
          </span>
        ) : (
          <>
            {mine ? (
              <Button size="sm" variant="outline" disabled={!!busy} onClick={() => run("leave", actions.leave)}>
                {spinner("leave") ?? <LogOut className="size-4" />} {t("weblab.lease.release")}
              </Button>
            ) : me.status === "queued" ? (
              <>
                <span className="text-xs font-medium">{t("weblab.lease.inQueue", { n: me.place ?? 0 })}</span>
                <Button size="sm" variant="outline" disabled={!!busy} onClick={() => run("leave", actions.leave)}>
                  {spinner("leave")} {t("weblab.lease.leaveQueue")}
                </Button>
              </>
            ) : (
              s.rig.enabled && (
                <Button size="sm" disabled={!!busy} onClick={() => run("request", actions.request)}>
                  {spinner("request") ?? <Hand className="size-4" />} {a ? t("weblab.lease.request") : t("weblab.lease.take")}
                </Button>
              )
            )}
            {me.canManage && a && (
              <>
                <Button size="sm" variant="outline" disabled={!!busy} onClick={() => run("extend", actions.extend)}>
                  {spinner("extend") ?? <Plus className="size-4" />} {t("weblab.lease.extend", { n: s.rig.sessionMinutes })}
                </Button>
                {!mine && (
                  <Button size="sm" variant="destructive" disabled={!!busy} onClick={() => run("revoke", actions.revoke)}>
                    {spinner("revoke") ?? <ShieldOff className="size-4" />} {t("weblab.lease.revoke")}
                  </Button>
                )}
              </>
            )}
          </>
        )}
      </div>
      {error && <p className="w-full text-xs text-destructive">{error}</p>}
    </section>
  );
}

function Info({ icon, title, meta }: { icon: ReactNode; title: string; meta: string }) {
  return (
    <div className="flex min-w-0 items-center gap-3">
      <span className="grid size-9 shrink-0 place-items-center rounded-full bg-muted text-muted-foreground">{icon}</span>
      <div className="min-w-0">
        <div className="font-semibold">{title}</div>
        <div className="text-xs text-muted-foreground">{meta}</div>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ tank controller panel
function NumberField({ k, label, spec, value, onChange, disabled, step }: { k: string; label: string; spec: ParamSpec | undefined; value: number; onChange: (k: string, v: number) => void; disabled: boolean; step: number }) {
  const min = spec?.type === "number" ? spec.min : undefined;
  const max = spec?.type === "number" ? spec.max : undefined;
  return (
    <label className="grid gap-0.5 rounded-lg border bg-background px-2.5 py-1.5 has-[:disabled]:opacity-60">
      <span className="text-[11px] text-muted-foreground">{label}</span>
      <input
        id={`wl-${k}`}
        type="number"
        className="w-full bg-transparent font-mono text-[15px] tabular-nums outline-none"
        value={Number.isFinite(value) ? value : ""}
        min={min}
        max={max}
        step={step}
        disabled={disabled}
        onChange={(e) => onChange(k, e.target.valueAsNumber)}
      />
    </label>
  );
}

function TankControls({ s, canControl, onSend }: { s: RigState; canControl: boolean; onSend: ((change: Record<string, unknown>) => Promise<unknown>) | null }) {
  const [staged, setStaged] = useState<Record<string, number>>({});
  const { busy, error, run, setError } = useAct();
  const p = s.params;
  const spec = s.spec.params;
  const mode = String(p.mode);
  const val = (k: string) => (k in staged ? staged[k]! : Number(p[k]));
  const set = (k: string, v: number) =>
    setStaged((st) => {
      const next = { ...st };
      if (v === Number(p[k])) delete next[k];
      else next[k] = v;
      return next;
    });
  const dis = !canControl || !!busy;
  const n = Object.keys(staged).length;
  const send = (key: string, change: Record<string, unknown>, after?: () => void) => {
    if (!onSend) return;
    // Out-of-range values never leave the page: the server would refuse them anyway.
    for (const [k, v] of Object.entries(change)) {
      const sp = spec[k];
      if (sp?.type === "number" && (typeof v !== "number" || !Number.isFinite(v) || v < sp.min || v > sp.max)) return setError(t("weblab.ctrl.range", { k: label(k), min: sp.min, max: sp.max }));
    }
    run(key, async () => {
      await onSend(change);
      after?.();
    });
  };
  const label = (k: string) => (({ sp: t("weblab.setpoint"), kp: "Kp", ti: "Ti", td: "Td", T: "T", hyst: t("weblab.ctrl.hyst"), manual: t("weblab.ctrl.manualOut"), a: "a", b: "b" }) as Record<string, string>)[k] ?? k;
  const big = (k: "sp" | "manual", unit: string, max: number) => (
    <div className="grid gap-1.5">
      <label htmlFor={`wl-${k}`} className="flex items-baseline justify-between text-xs text-muted-foreground">
        {k === "sp" ? t("weblab.setpoint") : t("weblab.ctrl.manualOut")}
        <span className="font-mono">0–{max} {unit}</span>
      </label>
      <div className="flex items-baseline gap-1.5">
        <input id={`wl-${k}`} type="number" min={0} max={max} disabled={dis} value={Number.isFinite(val(k)) ? val(k) : ""} onChange={(e) => set(k, e.target.valueAsNumber)} onKeyDown={(e) => e.key === "Enter" && n && send("apply", staged, () => setStaged({}))} style={{ width: `${Math.max(2, String(Number.isFinite(val(k)) ? val(k) : "").length) + 0.6}ch` }} className="bg-transparent font-mono text-3xl font-semibold tabular-nums outline-none disabled:opacity-60" />
        <span className="text-muted-foreground">{unit}</span>
      </div>
      <input type="range" min={0} max={max} value={Number.isFinite(val(k)) ? val(k) : 0} disabled={dis} onChange={(e) => set(k, Number(e.target.value))} aria-label={k === "sp" ? t("weblab.setpoint") : t("weblab.ctrl.manualOut")} className="w-full accent-[var(--primary)]" />
    </div>
  );

  return (
    <div className="grid gap-4">
      {!canControl && (
        <div className="flex items-center gap-2 rounded-lg bg-muted px-3 py-2 text-xs text-muted-foreground">
          <Lock className="size-3.5 shrink-0" /> {onSend ? t("weblab.ctrl.lockedMember") : t("weblab.ctrl.lockedPublic")}
        </div>
      )}
      <div className="grid gap-1.5">
        <span className="text-xs text-muted-foreground">{t("weblab.ctrl.mode")}</span>
        <div className="flex rounded-lg bg-muted p-0.5" role="radiogroup" aria-label={t("weblab.ctrl.mode")}>
          {(["manual", "onoff", "pid"] as const).map((m) => (
            <button
              key={m}
              type="button"
              role="radio"
              aria-checked={mode === m}
              disabled={dis}
              onClick={() => mode !== m && send(`mode-${m}`, { mode: m })}
              className={`flex flex-1 items-center justify-center gap-1 rounded-md px-2 py-1.5 text-xs font-medium transition disabled:cursor-not-allowed ${mode === m ? "bg-card text-foreground shadow-sm" : "text-muted-foreground"}`}
            >
              {busy === `mode-${m}` && <LoaderCircle className="size-3 animate-spin" />}
              {t(`weblab.ctrl.modes.${m}`)}
            </button>
          ))}
        </div>
      </div>
      {mode === "manual" ? big("manual", "%", 100) : big("sp", "mm", 290)}
      {mode === "pid" && (
        <div className="grid grid-cols-3 gap-2">
          <NumberField k="kp" label="Kp" spec={spec.kp} value={val("kp")} onChange={set} disabled={dis} step={0.1} />
          <NumberField k="ti" label="Ti (s)" spec={spec.ti} value={val("ti")} onChange={set} disabled={dis} step={1} />
          <NumberField k="td" label="Td (s)" spec={spec.td} value={val("td")} onChange={set} disabled={dis} step={0.1} />
          <NumberField k="T" label={t("weblab.ctrl.sample")} spec={spec.T} value={val("T")} onChange={set} disabled={dis} step={0.1} />
        </div>
      )}
      {mode === "onoff" && (
        <div className="grid grid-cols-2 gap-2">
          <NumberField k="hyst" label={`${t("weblab.ctrl.hyst")} (mm)`} spec={spec.hyst} value={val("hyst")} onChange={set} disabled={dis} step={1} />
          <NumberField k="T" label={t("weblab.ctrl.sample")} spec={spec.T} value={val("T")} onChange={set} disabled={dis} step={0.1} />
        </div>
      )}
      <label className="flex items-center justify-between gap-3 text-sm">
        <span>
          {t("weblab.ctrl.drain")}
          <span className="block text-xs text-muted-foreground">{t("weblab.ctrl.drainHint")}</span>
        </span>
        <input type="checkbox" className="size-5 accent-[var(--primary)]" checked={p.drain === true} disabled={dis} onChange={(e) => send("drain", { drain: e.target.checked })} />
      </label>
      <details className="border-t pt-3">
        <summary className="cursor-pointer text-xs text-muted-foreground">{t("weblab.ctrl.calibration")}</summary>
        <div className="mt-3 grid grid-cols-2 gap-2">
          <NumberField k="a" label="a" spec={spec.a} value={val("a")} onChange={set} disabled={dis} step={0.0001} />
          <NumberField k="b" label="b" spec={spec.b} value={val("b")} onChange={set} disabled={dis} step={0.1} />
        </div>
      </details>
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>{n ? t("weblab.ctrl.pending", { n }) : t("weblab.ctrl.inSync")}</span>
        <span className="flex gap-2">
          <Button size="sm" variant="outline" disabled={!n || dis} onClick={() => setStaged({})}>
            {t("weblab.ctrl.discard")}
          </Button>
          <Button size="sm" disabled={!n || dis} onClick={() => send("apply", staged, () => setStaged({}))}>
            {busy === "apply" && <LoaderCircle className="size-4 animate-spin" />} {t("weblab.ctrl.apply")}
          </Button>
        </span>
      </div>
      {error && <p className="text-xs text-destructive">{error}</p>}
    </div>
  );
}

// ------------------------------------------------------------------ stepper / thermal controls
// Described by a small config: the mode switch, one big value (setpoint/target/output), numeric
// gains, selects and switches. Numbers are staged and sent with Apply; mode, selects and switches
// go at once -- same behaviour as the tank's panel.
type Field = { key: string; label: string; step: number; unit?: string };
type CtrlCfg = {
  modes: string[];
  big: (mode: string) => Field | null;
  numbers: (mode: string) => Field[];
  selects: (mode: string) => { key: string; label: string; options: { value: string; label: string }[] }[];
  toggles: { key: string; label: string; hint: string }[];
};
const CTRL: Partial<Record<RigState["rig"]["kind"], CtrlCfg>> = {
  stepper: {
    modes: ["position", "speed"],
    big: (m) => (m === "speed" ? { key: "rpm", label: t("weblab.stepper.speed"), step: 1, unit: "rpm" } : { key: "target", label: t("weblab.stepper.target"), step: 1, unit: "°" }),
    numbers: (m) => [...(m === "position" ? [{ key: "rpm", label: t("weblab.stepper.rpmMax"), step: 1 }] : []), { key: "acc", label: t("weblab.stepper.acc"), step: 5 }],
    selects: (m) => [
      ...(m === "speed" ? [{ key: "dir", label: t("weblab.stepper.dir"), options: [{ value: "cw", label: t("weblab.stepper.cw") }, { value: "ccw", label: t("weblab.stepper.ccw") }] }] : []),
      { key: "micro", label: t("weblab.stepper.micro"), options: ["1", "2", "4", "8", "16", "32"].map((v) => ({ value: v, label: `1/${v}` })) },
    ],
    toggles: [{ key: "enable", label: t("weblab.stepper.enable"), hint: t("weblab.stepper.enableHint") }],
  },
  thermal: {
    modes: ["manual", "pid"],
    big: (m) => (m === "manual" ? { key: "manual", label: t("weblab.thermal.heater"), step: 1, unit: "%" } : { key: "sp", label: t("weblab.setpoint"), step: 0.5, unit: "°C" }),
    numbers: (m) =>
      m === "pid"
        ? [
            { key: "kp", label: "Kp", step: 0.5 },
            { key: "ti", label: "Ti (s)", step: 5 },
            { key: "td", label: "Td (s)", step: 1 },
            { key: "T", label: t("weblab.ctrl.sample"), step: 0.5 },
          ]
        : [],
    selects: () => [],
    toggles: [{ key: "fan", label: t("weblab.thermal.fan"), hint: t("weblab.thermal.fanHint") }],
  },
};

function KindControls({ s, cfg, canControl, onSend }: { s: RigState; cfg: CtrlCfg; canControl: boolean; onSend: ((change: Record<string, unknown>) => Promise<unknown>) | null }) {
  const [staged, setStaged] = useState<Record<string, number>>({});
  const { busy, error, run, setError } = useAct();
  const p = s.params;
  const spec = s.spec.params;
  const mode = String(p.mode);
  const val = (k: string) => (k in staged ? staged[k]! : Number(p[k]));
  const set = (k: string, v: number) =>
    setStaged((st) => {
      const next = { ...st };
      if (v === Number(p[k])) delete next[k];
      else next[k] = v;
      return next;
    });
  const dis = !canControl || !!busy;
  const n = Object.keys(staged).length;
  const send = (key: string, change: Record<string, unknown>, after?: () => void) => {
    if (!onSend) return;
    for (const [k, v] of Object.entries(change)) {
      const sp = spec[k];
      if (sp?.type === "number" && (typeof v !== "number" || !Number.isFinite(v) || v < sp.min || v > sp.max)) return setError(t("weblab.ctrl.range", { k, min: sp.min, max: sp.max }));
    }
    run(key, async () => {
      await onSend(change);
      after?.();
    });
  };
  const big = cfg.big(mode);
  const bigSpec = big ? spec[big.key] : undefined;
  return (
    <div className="grid gap-4">
      {!canControl && (
        <div className="flex items-center gap-2 rounded-lg bg-muted px-3 py-2 text-xs text-muted-foreground">
          <Lock className="size-3.5 shrink-0" /> {onSend ? t("weblab.ctrl.lockedMember") : t("weblab.ctrl.lockedPublic")}
        </div>
      )}
      <div className="grid gap-1.5">
        <span className="text-xs text-muted-foreground">{t("weblab.ctrl.mode")}</span>
        <div className="flex rounded-lg bg-muted p-0.5" role="radiogroup" aria-label={t("weblab.ctrl.mode")}>
          {cfg.modes.map((m) => (
            <button
              key={m}
              type="button"
              role="radio"
              aria-checked={mode === m}
              disabled={dis}
              onClick={() => mode !== m && send(`mode-${m}`, { mode: m })}
              className={`flex flex-1 items-center justify-center gap-1 rounded-md px-2 py-1.5 text-xs font-medium transition disabled:cursor-not-allowed ${mode === m ? "bg-card text-foreground shadow-sm" : "text-muted-foreground"}`}
            >
              {busy === `mode-${m}` && <LoaderCircle className="size-3 animate-spin" />}
              {t(`weblab.ctrl.modes.${m as "manual"}`)}
            </button>
          ))}
        </div>
      </div>
      {big && bigSpec?.type === "number" && (
        <div className="grid gap-1.5">
          <label htmlFor={`wl-${big.key}`} className="flex items-baseline justify-between text-xs text-muted-foreground">
            {big.label}
            <span className="font-mono">
              {bigSpec.min}–{bigSpec.max} {big.unit}
            </span>
          </label>
          <div className="flex items-baseline gap-1.5">
            <input
              id={`wl-${big.key}`}
              type="number"
              min={bigSpec.min}
              max={bigSpec.max}
              step={big.step}
              disabled={dis}
              value={Number.isFinite(val(big.key)) ? val(big.key) : ""}
              onChange={(e) => set(big.key, e.target.valueAsNumber)}
              onKeyDown={(e) => e.key === "Enter" && n && send("apply", staged, () => setStaged({}))}
              style={{ width: `${Math.max(2, String(Number.isFinite(val(big.key)) ? val(big.key) : "").length) + 0.6}ch` }}
              className="bg-transparent font-mono text-3xl font-semibold tabular-nums outline-none disabled:opacity-60"
            />
            <span className="text-muted-foreground">{big.unit}</span>
          </div>
          <input type="range" min={bigSpec.min} max={bigSpec.max} step={big.step} value={Number.isFinite(val(big.key)) ? val(big.key) : bigSpec.min} disabled={dis} onChange={(e) => set(big.key, Number(e.target.value))} aria-label={big.label} className="w-full accent-[var(--primary)]" />
        </div>
      )}
      {cfg.numbers(mode).length > 0 && (
        <div className="grid grid-cols-2 gap-2">
          {cfg.numbers(mode).map((f) => (
            <NumberField key={f.key} k={f.key} label={f.label} spec={spec[f.key]} value={val(f.key)} onChange={set} disabled={dis} step={f.step} />
          ))}
        </div>
      )}
      {cfg.selects(mode).map((sel) => (
        <label key={sel.key} className="flex items-center justify-between gap-3 text-sm">
          <span>{sel.label}</span>
          <select id={`wl-${sel.key}`} className="h-8 rounded-md border bg-background px-2 text-sm disabled:opacity-60" value={String(p[sel.key])} disabled={dis} onChange={(e) => send(sel.key, { [sel.key]: e.target.value })}>
            {sel.options.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </label>
      ))}
      {cfg.toggles.map((tg) => (
        <label key={tg.key} className="flex items-center justify-between gap-3 text-sm">
          <span>
            {tg.label}
            <span className="block text-xs text-muted-foreground">{tg.hint}</span>
          </span>
          <input type="checkbox" className="size-5 accent-[var(--primary)]" checked={p[tg.key] === true} disabled={dis} onChange={(e) => send(tg.key, { [tg.key]: e.target.checked })} />
        </label>
      ))}
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>{n ? t("weblab.ctrl.pending", { n }) : t("weblab.ctrl.inSync")}</span>
        <span className="flex gap-2">
          <Button size="sm" variant="outline" disabled={!n || dis} onClick={() => setStaged({})}>
            {t("weblab.ctrl.discard")}
          </Button>
          <Button size="sm" disabled={!n || dis} onClick={() => send("apply", staged, () => setStaged({}))}>
            {busy === "apply" && <LoaderCircle className="size-4 animate-spin" />} {t("weblab.ctrl.apply")}
          </Button>
        </span>
      </div>
      {error && <p className="text-xs text-destructive">{error}</p>}
    </div>
  );
}

// ------------------------------------------------------------------ queue (leads run it)
function QueuePanel({ s, actions }: { s: RigState; actions: RigActions | null }) {
  const { busy, error, run } = useAct();
  const manage = !!s.me?.canManage && !!actions;
  if (!s.queue.length) return null;
  const ids = s.queue.map((q) => q.sessionId);
  const move = (i: number, d: -1 | 1) => {
    const next = [...ids];
    [next[i], next[i + d]] = [next[i + d]!, next[i]!];
    run(`move-${i}`, () => actions!.reorder(next));
  };
  return (
    <Panel title={t("weblab.queue.title")} aside={<span className="text-xs text-muted-foreground">{manage ? t("weblab.queue.leadHint") : t("weblab.queue.autoHint")}</span>}>
      <ol className="grid gap-1">
        {s.queue.map((q, i) => (
          <li key={q.sessionId} className="flex items-center gap-2 rounded-lg px-1 py-1 text-sm">
            <span className="w-5 text-right font-mono text-xs text-muted-foreground">{q.place}</span>
            <span className="grid size-7 place-items-center rounded-full bg-muted text-[11px] font-semibold">{initials(q.name)}</span>
            <span className="min-w-0 flex-1 truncate">{q.name}</span>
            <span className="font-mono text-xs text-muted-foreground">{fmtTime(q.requestedAt, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" })}</span>
            {manage && (
              <span className="flex items-center gap-0.5">
                <Button size="icon-xs" variant="ghost" disabled={!!busy || i === 0} onClick={() => move(i, -1)} aria-label={t("weblab.queue.up")}>
                  <ArrowUp />
                </Button>
                <Button size="icon-xs" variant="ghost" disabled={!!busy || i === s.queue.length - 1} onClick={() => move(i, 1)} aria-label={t("weblab.queue.down")}>
                  <ArrowDown />
                </Button>
                <Button size="icon-xs" variant="outline" disabled={!!busy} onClick={() => run(`grant-${q.sessionId}`, () => actions!.grant(q.sessionId))} aria-label={t("weblab.queue.grant")} title={t("weblab.queue.grant")}>
                  <Crown />
                </Button>
                <Button size="icon-xs" variant="ghost" disabled={!!busy} onClick={() => run(`rm-${q.sessionId}`, () => actions!.remove(q.sessionId))} aria-label={t("weblab.queue.remove")}>
                  <UserMinus />
                </Button>
              </span>
            )}
          </li>
        ))}
      </ol>
      {error && <p className="mt-2 text-xs text-destructive">{error}</p>}
    </Panel>
  );
}

// ------------------------------------------------------------------ command log
function CommandLog({ s }: { s: RigState }) {
  const fmtChange = (c: Record<string, unknown>) =>
    Object.entries(c)
      .map(([k, v]) => `${k}=${typeof v === "boolean" ? (v ? "on" : "off") : String(v)}`)
      .join(", ");
  return (
    <Panel title={t("weblab.log.title")} aside={<span className="text-[11px] text-muted-foreground">{s.rig.driver === "sim" ? t("weblab.log.sim") : t("weblab.log.device")}</span>}>
      {s.log.length === 0 ? (
        <p className="text-xs text-muted-foreground">{t("weblab.log.empty")}</p>
      ) : (
        <ul className="grid max-h-60 overflow-auto text-xs">
          {s.log.map((l) => (
            <li key={l.id} className="grid grid-cols-[4rem_1fr_auto] items-baseline gap-2 border-b py-1.5 last:border-0">
              <span className="font-mono text-muted-foreground">{fmtTime(l.at, { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" })}</span>
              <span className="min-w-0 break-words">
                <span className="font-mono">{fmtChange(l.change)}</span> <span className="text-muted-foreground">· {l.by === "platform" ? t("weblab.log.platform") : l.by === "controller" ? t("weblab.log.controller") : l.by}</span>
              </span>
              <span
                className={`rounded-full px-2 py-px text-[11px] ${l.status === "applied" ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400" : l.status === "sent" ? "bg-amber-500/15 text-amber-700 dark:text-amber-400" : "bg-destructive/15 text-destructive"}`}
                title={l.error ?? undefined}
              >
                {l.status === "applied" ? (l.latencyMs != null && l.latencyMs > 0 ? t("weblab.log.appliedMs", { ms: l.latencyMs }) : t("weblab.log.applied")) : l.status === "sent" ? t("weblab.log.sent") : t("weblab.log.failed")}
              </span>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

// ------------------------------------------------------------------ the page
const WINDOWS = [60, 300, 900] as const;

export function RigView({ s, live, last, frames, serverNow, actions, cameraPlayUrl }: { s: RigState; live: Live; last: Frame | null; frames: React.RefObject<Frame[]>; serverNow: () => number; actions: RigActions | null; cameraPlayUrl: string }) {
  const [windowSec, setWindowSec] = useState<number>(300);
  useTicker(1000);
  const canControl = s.me?.status === "active" && s.me.epoch === s.epoch && !!actions;
  const v = last?.v ?? {};
  const age = last ? (serverNow() - last.t) / 1000 : null;
  const ui = KIND_UI[s.rig.kind];
  const showSp = ui.showSp(s.params);
  const trend = useMemo(() => ui.trend(s.params), [ui, s.params]);
  const kpis = last ? ui.kpis(v, s.params) : ui.kpis({}, s.params);
  const Process = ui.Process;
  const ctrl = CTRL[s.rig.kind];
  const camera = useMemo(
    () => (s.rig.camera ? { kind: s.rig.camera.kind, url: s.rig.camera.url ?? "", name: s.rig.camera.name ?? s.rig.name, snapshotIntervalSec: 2, playUrl: s.rig.camera.kind === "rtsp" ? cameraPlayUrl : undefined } : null),
    [s.rig.camera, s.rig.name, cameraPlayUrl],
  );
  const n1 = (x: number | undefined | null, d = 1) => (x == null || !Number.isFinite(x) ? "–" : fmtNumber(x, { minimumFractionDigits: d, maximumFractionDigits: d }));

  return (
    <div className="grid gap-4">
      <LeaseBar s={s} actions={actions} serverNow={serverNow} />
      <div className="grid items-start gap-4 xl:grid-cols-[minmax(0,1fr)_22rem]">
        <div className="grid min-w-0 gap-4">
          <div className="grid gap-4 md:grid-cols-2">
            <Panel title={ui.title} aside={<LiveBadge live={live} sim={s.rig.driver === "sim"} />}>
              <Process frame={last} params={s.params} />
            </Panel>
            <Panel title={t("weblab.camera.title")}>
              {camera ? (
                <div className="relative aspect-[4/3] max-w-full overflow-hidden rounded-lg bg-black">
                  <StreamFeed key={`${camera.kind}:${camera.url}:${camera.playUrl ?? ""}`} camera={camera} />
                  <span className="absolute left-2 top-2">
                    <span className="inline-flex items-center gap-1.5 rounded-full bg-black/50 px-2 py-0.5 text-[11px] font-semibold tracking-wider text-white">
                      <span className="size-2 animate-pulse rounded-full bg-red-500" /> {t("weblab.live")}
                    </span>
                  </span>
                </div>
              ) : (
                <div className="grid aspect-[4/3] max-w-full place-items-center rounded-lg border border-dashed text-center text-xs text-muted-foreground">
                  <div className="grid justify-items-center gap-2 px-6">
                    <VideoOff className="size-6" />
                    {t("weblab.camera.none")}
                  </div>
                </div>
              )}
            </Panel>
          </div>
          <section className="min-w-0 rounded-xl border bg-card">
            <header className="flex flex-wrap items-center justify-between gap-2 px-4 pt-3">
              <h2 className="text-sm font-semibold">{t("weblab.trend.titleOf", { pv: trend.pvLabel, sp: trend.spLabel.toLowerCase() })}</h2>
              <div className="flex rounded-lg bg-muted p-0.5" role="radiogroup" aria-label={t("weblab.trend.window")}>
                {WINDOWS.map((w) => (
                  <button key={w} type="button" role="radio" aria-checked={windowSec === w} onClick={() => setWindowSec(w)} className={`rounded-md px-2.5 py-1 text-xs ${windowSec === w ? "bg-card shadow-sm" : "text-muted-foreground"}`}>
                    {w < 60 ? `${w} s` : `${w / 60} min`}
                  </button>
                ))}
              </div>
            </header>
            <div className="px-4 pb-3 pt-2">
              <div className="mb-1 flex flex-wrap gap-4 text-xs text-muted-foreground">
                <span className="flex items-center gap-1.5">
                  <i className="inline-block h-0.5 w-4 rounded bg-[oklch(0.62_0.12_235)]" /> {trend.pvLabel} ({trend.pvUnit})
                </span>
                {showSp && (
                  <span className="flex items-center gap-1.5">
                    <i className="inline-block h-0.5 w-4 rounded bg-[var(--chart-3)]" /> {trend.spLabel} ({trend.pvUnit})
                  </span>
                )}
                <span className="flex items-center gap-1.5">
                  <i className="inline-block h-0.5 w-4 rounded bg-[var(--chart-4)]" /> {trend.effortLabel} ({trend.effortUnit})
                </span>
              </div>
              <Trend frames={frames} spec={trend} windowSec={windowSec} showSp={showSp} />
            </div>
            <dl className="grid grid-cols-2 border-t sm:grid-cols-4 [&>div]:grid [&>div]:gap-0.5 [&>div]:px-4 [&>div]:py-3">
              {kpis.map((k, i) => (
                <div key={k.label} className={i === 0 ? "border-r" : i === 1 ? "sm:border-r" : "border-r border-t sm:border-t-0"}>
                  <dt className="text-[11px] uppercase tracking-wider text-muted-foreground">{k.label}</dt>
                  <dd className="font-mono text-2xl font-semibold tabular-nums">
                    {n1(k.value, k.digits ?? 1)}
                    {k.value != null && Number.isFinite(k.value) && <small className="ml-1 text-xs font-normal text-muted-foreground">{k.unit}</small>}
                  </dd>
                </div>
              ))}
              <div className="border-t sm:border-t-0">
                <dt className="text-[11px] uppercase tracking-wider text-muted-foreground">{t("weblab.kpi.lastReading")}</dt>
                <dd className={`font-mono text-2xl font-semibold tabular-nums ${age != null && age > 5 ? "text-amber-600 dark:text-amber-400" : ""}`}>
                  {age == null ? "–" : n1(Math.max(0, age))}
                  <small className="ml-1 text-xs font-normal text-muted-foreground">{t("weblab.kpi.sAgo")}</small>
                </dd>
              </div>
            </dl>
          </section>
        </div>
        <aside className="grid gap-4 xl:sticky xl:top-4">
          <Panel title={t("weblab.ctrl.title")} aside={<span className="rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">{t(`weblab.ctrl.modes.${String(s.params.mode) as "manual"}`)}</span>}>
            {ctrl ? (
              <KindControls key={`${s.rig.id}:${s.epoch}`} s={s} cfg={ctrl} canControl={canControl} onSend={actions ? actions.command : null} />
            ) : (
              <TankControls key={`${s.epoch}`} s={s} canControl={canControl} onSend={actions ? actions.command : null} />
            )}
          </Panel>
          <QueuePanel s={s} actions={actions} />
          <CommandLog s={s} />
        </aside>
      </div>
    </div>
  );
}
