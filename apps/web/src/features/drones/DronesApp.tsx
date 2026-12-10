import { useMemo, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Download, Plane, Plus, Trash2, Upload } from "lucide-react";
import { Button } from "@/components/ui/button";
import { TeamViewBar } from "@/components/TeamViewBar";
import { cn } from "@/lib/utils";
import { apiFetch } from "@/lib/api";
import { fmtDateTime, fmtNumber, t, type MessageKey } from "@/i18n";
import {
  FLIGHT_MODES,
  airborne,
  dronesCall,
  dronesQuery,
  flightQuery,
  flightsQuery,
  kmzUrl,
  playUrl,
  learnCodes,
  routeLength,
  type Aircraft,
  type DronesData,
  type FlightAuthorization,
  type Route,
  type Waypoint,
} from "@/lib/drones";
import { DroneMap } from "./DroneMap";
import { WebRtcFeed } from "@/features/tvs/WebRtcFeed";
import { AIRCRAFT_MODELS, AIRCRAFT_NAMES, DJI_CONTROLLER_NAMES, controllersFor, type DjiController } from "@zc8/types";
import { useNow } from "@/features/can2/use-now";

// Drones (/{org}/drones, ?team=, ?tab=live|flights|routes; DECISIONS.md D54): the org's aircraft
// connected through DJI Pilot 2's third-party cloud -- live position and telemetry, flights with
// tracks and pre-flight authorizations, and routes exported as DJI WPML for Pilot 2.

export type DronesSearch = { team?: string; tab?: "live" | "flights" | "routes"; aircraft?: string; flight?: string; route?: string };
const input = "w-full rounded border bg-background px-2 py-1.5 text-sm";
const STALE_MS = 60_000;
const CHECKLIST = ["sarpas", "notam", "weather", "battery", "propellers", "area", "firmware"] as const;

function Panel({ title, children, aside }: { title: string; children: ReactNode; aside?: ReactNode }) {
  return (
    <section className="space-y-3 rounded-xl border bg-card p-4 shadow-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold">{title}</h3>
        {aside}
      </div>
      {children}
    </section>
  );
}
function Field({ label, children, hint }: { label: string; children: ReactNode; hint?: string }) {
  return (
    <label className="flex flex-col gap-1 text-sm">
      <span className="text-xs font-medium text-muted-foreground">{label}</span>
      {children}
      {hint && <span className="text-xs text-muted-foreground">{hint}</span>}
    </label>
  );
}

export function DronesApp({ org, search, go }: { org: string; search: DronesSearch; go: (s: Partial<DronesSearch>) => void }) {
  const q = useQuery(dronesQuery(org, search.team));
  const tab = search.tab ?? "live";
  return (
    <div className="mx-auto w-full max-w-[110rem] space-y-4 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Plane className="size-5 text-sky-600" />
          <h1 className="text-xl font-semibold">{t("apps.drones")}</h1>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <nav className="flex gap-1 rounded-lg border bg-card p-1">
            {(["live", "flights", "routes"] as const).map((x) => (
              <button key={x} type="button" onClick={() => go({ tab: x })} className={cn("rounded-md px-3 py-1 text-sm", tab === x ? "bg-primary text-primary-foreground" : "hover:bg-muted")}>
                {t(`drones.tab.${x}`)}
              </button>
            ))}
          </nav>
          <TeamViewBar org={org} app="drones" team={search.team} />
        </div>
      </div>
      {!q.data ? (
        <p className="text-sm text-muted-foreground">{q.error ? (q.error as Error).message : t("common.loading")}</p>
      ) : tab === "flights" ? (
        <FlightsTab org={org} search={search} go={go} data={q.data} />
      ) : tab === "routes" ? (
        <RoutesTab org={org} search={search} go={go} data={q.data} />
      ) : (
        <LiveTab org={org} search={search} go={go} data={q.data} />
      )}
    </div>
  );
}

// ── Live ────────────────────────────────────────────────────────────────────────────────────────
function status(a: Aircraft, now: number) {
  const p = a.lastPosition;
  if (!p || now - new Date(p.at).getTime() > STALE_MS) return a.onlineAt ? "online" : "offline";
  return airborne(p.mode) ? "flying" : "ground";
}
const STATUS_CLS: Record<string, string> = {
  flying: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400",
  ground: "bg-slate-500/15 text-slate-700 dark:text-slate-300",
  online: "bg-sky-500/15 text-sky-700 dark:text-sky-300",
  offline: "bg-muted text-muted-foreground",
};

function LiveTab({ org, search, go, data }: { org: string; search: DronesSearch; go: (s: Partial<DronesSearch>) => void; data: DronesData }) {
  const sel = data.aircraft.find((a) => a.id === search.aircraft) ?? data.aircraft[0];
  const liveFlight = useQuery({ ...flightQuery(org, search.team, sel?.flight?.id ?? "", true), enabled: !!sel?.flight });
  const track = useMemo(() => (liveFlight.data?.track ?? []).map(([, lat, lng]) => ({ lat, lng })), [liveFlight.data]);
  const [adding, setAdding] = useState(false);
  const now = useNow(5_000);
  return (
    <div className="grid gap-4 xl:grid-cols-[1fr_24rem]">
      <DroneMap aircraft={data.aircraft} selectedAircraft={sel?.id} onSelectAircraft={(id) => go({ aircraft: id })} track={track} fitKey={`${data.aircraft.length}`} height="min(70vh, 640px)" />
      <aside className="space-y-3">
        <ul className="space-y-2">
          {data.aircraft.map((a) => {
            const st = status(a, now);
            const p = a.lastPosition;
            return (
              <li key={a.id}>
                <button type="button" onClick={() => go({ aircraft: a.id })} className={cn("w-full rounded-xl border bg-card p-3 text-left shadow-xs", sel?.id === a.id && "border-primary")}>
                  <div className="flex items-center gap-2">
                    <span className="font-medium">{a.name}</span>
                    <span className={cn("ml-auto rounded px-1.5 py-0.5 text-xs font-medium", STATUS_CLS[st])}>{t(`drones.status.${st}`)}</span>
                  </div>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {a.model.toUpperCase()}
                    {a.team && ` · ${a.team}`}
                    {p?.battery != null && ` · ${fmtNumber(p.battery, { maximumFractionDigits: 0 })}%`}
                    {p?.elevation != null && ` · ${fmtNumber(p.elevation, { maximumFractionDigits: 0 })} m`}
                    {a.link === "cloud" && !a.paired && ` · ${t("drones.notPaired")}`}
                    {a.link === "rtmp" && ` · ${t("drones.rtmp.badge")}`}
                  </p>
                </button>
              </li>
            );
          })}
        </ul>
        {data.aircraft.length === 0 && !adding && <p className="rounded-xl border border-dashed p-4 text-sm text-muted-foreground">{t("drones.none")}</p>}
        {data.canCreate && (adding ? <NewAircraft org={org} team={search.team} data={data} onDone={(id) => (setAdding(false), id && go({ aircraft: id }))} /> : (
          <Button size="sm" variant="outline" onClick={() => setAdding(true)}>
            <Plus className="size-4" /> {t("drones.addAircraft")}
          </Button>
        ))}
        {sel && <AircraftPanel key={sel.id} org={org} team={search.team} a={sel} onFlights={() => go({ tab: "flights", aircraft: sel.id })} />}
        {sel?.paired && sel.link === "cloud" && <LiveVideo key={`v-${sel.id}`} org={org} team={search.team} a={sel} />}
        {sel?.link === "rtmp" && <RtmpVideo key={`r-${sel.id}`} org={org} team={search.team} a={sel} />}
      </aside>
    </div>
  );
}

function Tile({ label, value, unit }: { label: string; value: number | string | null | undefined; unit?: string }) {
  return (
    <div className="rounded-lg bg-muted/50 p-2">
      <dt className="text-[11px] text-muted-foreground">{label}</dt>
      <dd className="font-semibold tabular-nums">
        {value == null ? "—" : typeof value === "number" ? fmtNumber(value, { maximumFractionDigits: 1 }) : value}
        {value != null && unit && <span className="ml-0.5 text-xs font-normal">{unit}</span>}
      </dd>
    </div>
  );
}

function AircraftPanel({ org, team, a, onFlights }: { org: string; team?: string; a: Aircraft; onFlights: () => void }) {
  const qc = useQueryClient();
  const p = a.lastPosition;
  const [pair, setPair] = useState<{ code: string; url: string } | null>(null);
  const [planning, setPlanning] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const run = async (fn: () => Promise<unknown>) => {
    setErr(null);
    try {
      await fn();
      await qc.invalidateQueries({ queryKey: ["drones", org] });
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  return (
    <Panel title={a.name} aside={<span className="text-xs text-muted-foreground">{p ? fmtDateTime(p.at) : "—"}</span>}>
      {a.link === "rtmp" && <p className="rounded-lg bg-muted/60 p-2 text-xs text-muted-foreground">{t("drones.rtmp.noTelemetry")}</p>}
      {a.link === "cloud" && (
      <dl className="grid grid-cols-3 gap-2 text-sm">
        <Tile label={t("drones.t.mode")} value={p?.mode != null ? t(`drones.mode.${FLIGHT_MODES[p.mode] ?? "standby"}` as MessageKey) : null} />
        <Tile label={t("drones.t.battery")} value={p?.battery} unit="%" />
        <Tile label={t("drones.t.elevation")} value={p?.elevation} unit="m" />
        <Tile label={t("drones.t.speed")} value={p?.speed} unit="m/s" />
        <Tile label={t("drones.t.heading")} value={p?.heading} unit="°" />
        <Tile label={t("drones.t.height")} value={p?.height} unit="m" />
      </dl>
      )}
      <p className="text-xs text-muted-foreground">
        {AIRCRAFT_NAMES[a.model as keyof typeof AIRCRAFT_NAMES] ?? a.model} · {DJI_CONTROLLER_NAMES[a.controller as DjiController] ?? a.controller} · {t("drones.sn")}: {a.aircraftSn ?? "—"} · {t("drones.rcSn")}: {a.rcSn ?? "—"}
      </p>
      {a.flight && <p className="text-xs font-medium text-emerald-700 dark:text-emerald-400">{t("drones.inFlight", { since: a.flight.startedAt ? fmtDateTime(a.flight.startedAt) : "—" })}</p>}
      {pair && (
        <div className="space-y-1 rounded-lg border border-primary/30 bg-primary/5 p-3 text-sm">
          <p className="text-2xl font-bold tracking-[0.3em] tabular-nums">{pair.code}</p>
          <p className="text-xs text-muted-foreground">{t("drones.pairHelp", { url: pair.url })}</p>
        </div>
      )}
      {err && <p className="text-xs text-destructive">{err}</p>}
      <div className="flex flex-wrap gap-2">
        {a.manage && a.link === "cloud" && (
          <Button size="sm" variant={a.paired ? "outline" : "default"} onClick={() => void run(async () => setPair(await dronesCall(org, team, "POST", `/aircraft/${a.id}/pair`)))}>
            {a.paired ? t("drones.repair") : t("drones.pair")}
          </Button>
        )}
        {a.operate && (
          <Button size="sm" variant="outline" onClick={() => setPlanning(!planning)}>
            {t("drones.planFlight")}
          </Button>
        )}
        <Button size="sm" variant="ghost" onClick={onFlights}>
          {t("drones.history")}
        </Button>
        {a.manage && (
          <Button size="sm" variant="ghost" onClick={() => window.confirm(t("drones.removeConfirm", { name: a.name })) && void run(() => dronesCall(org, team, "DELETE", `/aircraft/${a.id}`))}>
            <Trash2 className="size-4" />
          </Button>
        )}
      </div>
      {planning && <AuthorizationForm initial={{}} onSave={(auth, notes) => run(async () => (await dronesCall(org, team, "POST", `/aircraft/${a.id}/flights`, { authorization: auth, notes }), setPlanning(false)))} />}
    </Panel>
  );
}

// Live video (D54 phase 2): Pilot 2 pushes RTMP to a video gateway, zc8 plays it like a camera.
function LiveVideo({ org, team, a }: { org: string; team?: string; a: Aircraft }) {
  const qc = useQueryClient();
  const [videoId, setVideoId] = useState("");
  const [quality, setQuality] = useState(0);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const live = (a.liveStatus ?? []).find((x) => x.status === 1);
  const cmd = a.liveCommand;
  const send = async (action: "start" | "stop") => {
    setErr(null);
    setBusy(true);
    try {
      await dronesCall(org, team, "POST", `/aircraft/${a.id}/live`, { action, ...(videoId ? { videoId } : {}), ...(action === "start" ? { quality } : {}) });
      await qc.invalidateQueries({ queryKey: ["drones", org] });
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const waiting = cmd && cmd.answeredAt === null;
  const startedOk = cmd?.method === "live_start_push" && cmd.result === 0;
  return (
    <Panel title={t("drones.live.title")} aside={live ? <span className="rounded bg-red-600 px-1.5 py-0.5 text-[10px] font-bold text-white">LIVE</span> : null}>
      <div className="aspect-video overflow-hidden rounded-lg bg-black">
        {live || startedOk ? (
          <WebRtcFeed key={`${a.id}:${cmd?.at ?? ""}`} play={playUrl(org, team, a.id)} name={a.name} />
        ) : (
          <div className="flex h-full items-center justify-center p-4 text-center text-xs text-white/60">{a.videos.length ? t("drones.live.off") : t("drones.live.noSources")}</div>
        )}
      </div>
      {a.videos.length > 1 && (
        <Field label={t("drones.live.source")}>
          <select className={input} value={videoId} onChange={(e) => setVideoId(e.target.value)}>
            <option value="">{t("drones.live.auto")}</option>
            {a.videos.map((v) => (
              <option key={v.videoId} value={v.videoId}>
                {v.camera} · {v.type ?? v.videoId.split("/").pop()}
              </option>
            ))}
          </select>
        </Field>
      )}
      {a.operate && (
        <div className="flex flex-wrap items-center gap-2">
          {!live ? (
            <>
              <select className="rounded border bg-background px-2 py-1 text-sm" value={quality} onChange={(e) => setQuality(Number(e.target.value))} aria-label={t("drones.live.quality")}>
                {[0, 1, 2, 3, 4].map((q) => (
                  <option key={q} value={q}>
                    {t(`drones.live.q${q}` as MessageKey)}
                  </option>
                ))}
              </select>
              <Button size="sm" disabled={busy || !!waiting} onClick={() => void send("start")}>
                {t("drones.live.start")}
              </Button>
            </>
          ) : (
            <Button size="sm" variant="outline" disabled={busy || !!waiting} onClick={() => void send("stop")}>
              {t("drones.live.stop")}
            </Button>
          )}
        </div>
      )}
      {waiting && <p className="text-xs text-muted-foreground">{t("drones.live.waiting")}</p>}
      {cmd?.error && <p className="text-xs text-destructive">{cmd.error}</p>}
      {err && <p className="text-xs text-destructive">{err}</p>}
    </Panel>
  );
}

// Live video of a DJI Fly aircraft (D65): DJI Fly pushes RTMP to the address below; zc8 plays it like
// a camera. The player keeps retrying, so it picks the stream up as soon as DJI Fly starts it.
function RtmpVideo({ org, team, a }: { org: string; team?: string; a: Aircraft }) {
  const [addr, setAddr] = useState<{ url: string; server: string; key: string; gateway: string } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [copied, setCopied] = useState("");
  const copy = (label: string, text: string) => {
    void navigator.clipboard?.writeText(text).then(() => setCopied(label), () => undefined);
  };
  return (
    <Panel title={t("drones.live.title")}>
      <div className="aspect-video overflow-hidden rounded-lg bg-black">
        <WebRtcFeed play={playUrl(org, team, a.id)} name={a.name} />
      </div>
      <p className="text-xs text-muted-foreground">{t("drones.rtmp.help")}</p>
      {a.operate && !addr && (
        <Button
          size="sm"
          onClick={() =>
            void dronesCall<NonNullable<typeof addr>>(org, team, "POST", `/aircraft/${a.id}/stream-address`).then(setAddr, (e: Error) => setErr(e.message))
          }
        >
          {t("drones.rtmp.get")}
        </Button>
      )}
      {addr && (
        <div className="space-y-2 rounded-lg border bg-muted/30 p-3 text-xs">
          {([["url", t("drones.rtmp.url"), addr.url], ["server", t("drones.rtmp.server"), addr.server], ["key", t("drones.rtmp.key"), addr.key]] as const).map(([k, label, v]) => (
            <div key={k}>
              <div className="mb-0.5 flex items-center justify-between font-medium">
                {label}
                <button type="button" className="text-primary hover:underline" onClick={() => copy(k, v)}>
                  {copied === k ? t("drones.rtmp.copied") : t("drones.rtmp.copy")}
                </button>
              </div>
              <code className="block break-all rounded bg-background p-1.5">{v}</code>
            </div>
          ))}
          <p className="text-muted-foreground">{t("drones.rtmp.expires", { gateway: addr.gateway })}</p>
        </div>
      )}
      {err && <p className="text-xs text-destructive">{err}</p>}
    </Panel>
  );
}

function NewAircraft({ org, team, data, onDone }: { org: string; team?: string; data: DronesData; onDone: (id?: string) => void }) {
  const qc = useQueryClient();
  const [f, setF] = useState({ name: "", model: "matrice4_t" as string, controller: "rc_plus_2" as DjiController, teamId: data.owners.org ? "" : (data.owners.teams[0]?.id ?? "") });
  const [err, setErr] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: () => dronesCall<{ id: string }>(org, team, "POST", "/aircraft", { name: f.name, model: f.model, controller: f.controller, ...(team ? {} : { teamId: f.teamId || null }) }),
    onError: (e) => setErr((e as Error).message),
    onSuccess: async (r) => {
      await qc.invalidateQueries({ queryKey: ["drones", org] });
      onDone(r.id);
    },
  });
  return (
    <form
      className="space-y-2 rounded-xl border bg-card p-3"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate();
      }}
    >
      <Field label={t("drones.name")}>
        <input required className={input} value={f.name} maxLength={80} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="M4T-01" />
      </Field>
      <Field label={t("drones.model")}>
        <select className={input} value={f.model} onChange={(e) => setF({ ...f, model: e.target.value, controller: controllersFor(e.target.value)[0]! })}>
          {AIRCRAFT_MODELS.map((m) => (
            <option key={m} value={m}>
              {AIRCRAFT_NAMES[m]}
            </option>
          ))}
        </select>
      </Field>
      <Field label={t("newDevice.controller")} hint={t("newDevice.controllerHint")}>
        <select className={input} value={f.controller} onChange={(e) => setF({ ...f, controller: e.target.value as DjiController })}>
          {controllersFor(f.model).map((k) => (
            <option key={k} value={k}>
              {DJI_CONTROLLER_NAMES[k]}
            </option>
          ))}
        </select>
      </Field>
      {!team && (data.owners.teams.length > 0 || data.owners.org) && (
        <Field label={t("drones.owner")}>
          <select className={input} value={f.teamId} onChange={(e) => setF({ ...f, teamId: e.target.value })}>
            {data.owners.org && <option value="">{t("drones.ownerOrg")}</option>}
            {data.owners.teams.map((tm) => (
              <option key={tm.id} value={tm.id}>
                {tm.slug}
              </option>
            ))}
          </select>
        </Field>
      )}
      {err && <p className="text-xs text-destructive">{err}</p>}
      <div className="flex gap-2">
        <Button size="sm" type="submit" disabled={!f.name.trim() || save.isPending}>
          {t("common.create")}
        </Button>
        <Button size="sm" type="button" variant="ghost" onClick={() => onDone()}>
          {t("common.cancel")}
        </Button>
      </div>
    </form>
  );
}

function AuthorizationForm({ initial, initialNotes = "", onSave }: { initial: FlightAuthorization; initialNotes?: string; onSave: (a: FlightAuthorization, notes: string) => Promise<unknown> | void }) {
  const [a, setA] = useState<FlightAuthorization>({ checklist: {}, ...initial });
  const [notes, setNotes] = useState(initialNotes);
  return (
    <form
      className="space-y-2 rounded-lg border p-3"
      onSubmit={(e) => {
        e.preventDefault();
        void onSave(a, notes);
      }}
    >
      <p className="text-xs text-muted-foreground">{t("drones.authHelp")}</p>
      <div className="grid gap-2 sm:grid-cols-2">
        <Field label={t("drones.sarpas")}>
          <input className={input} value={a.sarpas ?? ""} maxLength={80} onChange={(e) => setA({ ...a, sarpas: e.target.value })} placeholder="SARPAS protocolo" />
        </Field>
        <Field label={t("drones.sarpasValid")}>
          <input type="datetime-local" className={input} value={a.sarpasValidUntil ?? ""} onChange={(e) => setA({ ...a, sarpasValidUntil: e.target.value })} />
        </Field>
      </div>
      <Field label={t("drones.flysafe")}>
        <input className={input} value={a.flysafe ?? ""} maxLength={200} onChange={(e) => setA({ ...a, flysafe: e.target.value })} placeholder={t("drones.flysafePh")} />
      </Field>
      <div className="flex flex-wrap gap-x-4 gap-y-1">
        {CHECKLIST.map((k) => (
          <label key={k} className="flex items-center gap-1.5 text-sm">
            <input type="checkbox" checked={!!a.checklist?.[k]} onChange={(e) => setA({ ...a, checklist: { ...a.checklist, [k]: e.target.checked } })} />
            {t(`drones.check.${k}`)}
          </label>
        ))}
      </div>
      <Field label={t("drones.notes")}>
        <textarea className={`${input} min-h-16`} value={notes} maxLength={2000} onChange={(e) => setNotes(e.target.value)} />
      </Field>
      <Button size="sm" type="submit">
        {t("common.save")}
      </Button>
    </form>
  );
}

// ── Flights ─────────────────────────────────────────────────────────────────────────────────────
function FlightsTab({ org, search, go, data }: { org: string; search: DronesSearch; go: (s: Partial<DronesSearch>) => void; data: DronesData }) {
  const sel = data.aircraft.find((a) => a.id === search.aircraft) ?? data.aircraft[0];
  const list = useQuery({ ...flightsQuery(org, search.team, sel?.id ?? ""), enabled: !!sel });
  const flightId = search.flight ?? list.data?.find((f) => f.status !== "planned")?.id;
  const f = useQuery({ ...flightQuery(org, search.team, flightId ?? "", true), enabled: !!flightId });
  const track = useMemo(() => (f.data?.track ?? []).map(([, lat, lng]) => ({ lat, lng })), [f.data]);
  const qc = useQueryClient();
  if (!sel) return <p className="text-sm text-muted-foreground">{t("drones.none")}</p>;
  const dur = f.data?.startedAt ? ((f.data.endedAt ? new Date(f.data.endedAt) : new Date()).getTime() - new Date(f.data.startedAt).getTime()) / 60_000 : null;
  return (
    <div className="grid gap-4 xl:grid-cols-[18rem_1fr_22rem]">
      <aside className="space-y-2">
        <select className={input} value={sel.id} onChange={(e) => go({ aircraft: e.target.value, flight: undefined })}>
          {data.aircraft.map((a) => (
            <option key={a.id} value={a.id}>
              {a.name}
            </option>
          ))}
        </select>
        <ul className="max-h-[70vh] space-y-1 overflow-auto">
          {(list.data ?? []).map((x) => (
            <li key={x.id}>
              <button type="button" onClick={() => go({ flight: x.id })} className={cn("w-full rounded-lg border p-2 text-left text-sm", x.id === flightId ? "border-primary bg-accent/50" : "hover:bg-muted/50")}>
                <span className="block font-medium">{x.startedAt ? fmtDateTime(x.startedAt) : t("drones.plannedAt", { when: fmtDateTime(x.createdAt) })}</span>
                <span className="text-xs text-muted-foreground">
                  {t(`drones.flightStatus.${x.status}`)}
                  {x.distanceM != null && ` · ${fmtNumber(x.distanceM / 1000, { maximumFractionDigits: 2 })} km`}
                  {x.authorization?.sarpas && ` · SARPAS ${x.authorization.sarpas}`}
                </span>
              </button>
            </li>
          ))}
          {list.data?.length === 0 && <li className="text-sm text-muted-foreground">{t("drones.noFlights")}</li>}
        </ul>
      </aside>
      <DroneMap track={track} fitKey={flightId} height="min(70vh, 640px)" />
      <aside className="space-y-3">
        {f.data && (
          <Panel title={f.data.startedAt ? fmtDateTime(f.data.startedAt) : t("drones.flightStatus.planned")}>
            <dl className="grid grid-cols-2 gap-2 text-sm">
              <Tile label={t("drones.f.duration")} value={dur} unit="min" />
              <Tile label={t("drones.f.distance")} value={f.data.distanceM != null ? f.data.distanceM / 1000 : null} unit="km" />
              <Tile label={t("drones.f.maxElevation")} value={f.data.maxElevationM} unit="m" />
              <Tile label={t("drones.f.battery")} value={f.data.batteryStart != null && f.data.batteryEnd != null ? `${fmtNumber(f.data.batteryStart)} → ${fmtNumber(f.data.batteryEnd)}` : null} unit="%" />
            </dl>
            <AuthorizationForm
              key={f.data.id}
              initial={f.data.authorization}
              initialNotes={f.data.notes ?? ""}
              onSave={async (auth, notes) => {
                await dronesCall(org, search.team, "PATCH", `/flights/${f.data!.id}`, { authorization: auth, notes });
                await qc.invalidateQueries({ queryKey: ["drones", org] });
              }}
            />
          </Panel>
        )}
      </aside>
    </div>
  );
}

// ── Routes ──────────────────────────────────────────────────────────────────────────────────────
function RoutesTab({ org, search, go, data }: { org: string; search: DronesSearch; go: (s: Partial<DronesSearch>) => void; data: DronesData }) {
  const route = data.routes.find((r) => r.id === search.route);
  const codes = data.codes.find((c) => c.model === "matrice4_t");
  return (
    <div className="grid gap-4 xl:grid-cols-[18rem_1fr]">
      <aside className="space-y-2">
        <Button size="sm" onClick={() => go({ route: "new" })}>
          <Plus className="size-4" /> {t("drones.newRoute")}
        </Button>
        <ul className="space-y-1">
          {data.routes.map((r) => (
            <li key={r.id}>
              <button type="button" onClick={() => go({ route: r.id })} className={cn("w-full rounded-lg border p-2 text-left text-sm", r.id === search.route ? "border-primary bg-accent/50" : "hover:bg-muted/50")}>
                <span className="block font-medium">{r.name}</span>
                <span className="text-xs text-muted-foreground">
                  {t("drones.routeSummary", { n: r.waypoints.length, km: fmtNumber(routeLength(r.waypoints) / 1000, { maximumFractionDigits: 2 }), h: r.heightM })}
                </span>
              </button>
            </li>
          ))}
        </ul>
        <LearnCodes org={org} team={search.team} known={!!codes} learnedAt={codes?.learnedAt} />
      </aside>
      {search.route ? <RouteEditor key={search.route} org={org} team={search.team} route={route} canExport={!!codes} onSaved={(id) => go({ route: id })} /> : <p className="text-sm text-muted-foreground">{t("drones.pickRoute")}</p>}
    </div>
  );
}

function LearnCodes({ org, team, known, learnedAt }: { org: string; team?: string; known: boolean; learnedAt?: string }) {
  const qc = useQueryClient();
  const [msg, setMsg] = useState<string | null>(null);
  return (
    <div className="space-y-1 rounded-lg border p-3 text-xs">
      <p className="font-medium">{t("drones.codesTitle")}</p>
      <p className="text-muted-foreground">{known ? t("drones.codesKnown", { when: learnedAt ? fmtDateTime(learnedAt) : "" }) : t("drones.codesUnknown")}</p>
      <label className="inline-flex cursor-pointer items-center gap-1 text-primary hover:underline">
        <Upload className="size-3.5" /> {t("drones.learnFromKmz")}
        <input
          type="file"
          accept=".kmz"
          className="hidden"
          onChange={async (e) => {
            const file = e.target.files?.[0];
            if (!file) return;
            try {
              const c = await learnCodes(org, team, "matrice4_t", file);
              setMsg(t("drones.learned", { drone: c.droneEnum, sub: c.droneSubEnum ?? "—", payload: c.payloadEnum ?? "—" }));
              await qc.invalidateQueries({ queryKey: ["drones", org] });
            } catch (err) {
              setMsg((err as Error).message);
            }
          }}
        />
      </label>
      {msg && <p className="text-muted-foreground">{msg}</p>}
    </div>
  );
}

function RouteEditor({ org, team, route, canExport, onSaved }: { org: string; team?: string; route?: Route; canExport: boolean; onSaved: (id: string) => void }) {
  const qc = useQueryClient();
  const [r, setR] = useState({ name: route?.name ?? "", heightM: route?.heightM ?? 60, speedMs: route?.speedMs ?? 8, finish: route?.finish ?? ("goHome" as Route["finish"]), waypoints: route?.waypoints ?? ([] as Waypoint[]) });
  const [selWp, setSelWp] = useState<number | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [dirty, setDirty] = useState(!route);
  const change = (fn: (x: typeof r) => typeof r) => (setR(fn), setDirty(true));
  const save = useMutation({
    mutationFn: () => (route ? dronesCall<Route>(org, team, "PATCH", `/routes/${route.id}`, r) : dronesCall<Route>(org, team, "POST", "/routes", r)),
    onMutate: () => setErr(null),
    onError: (e) => setErr((e as Error).message),
    onSuccess: async (row) => {
      setDirty(false);
      await qc.invalidateQueries({ queryKey: ["drones", org] });
      onSaved(row.id);
    },
  });
  const wp = selWp !== null ? r.waypoints[selWp] : undefined;
  const setWp = (patch: Partial<Waypoint>) => change((x) => ({ ...x, waypoints: x.waypoints.map((w, i) => (i === selWp ? { ...w, ...patch } : w)) }));
  const download = async () => {
    setErr(null);
    const res = await apiFetch(kmzUrl(org, team, route!.id));
    if (!res.ok) return setErr(((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? `${res.status}`);
    const blob = await res.blob();
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${route!.name}.kmz`;
    a.click();
    URL.revokeObjectURL(a.href);
  };
  return (
    <div className="grid gap-4 2xl:grid-cols-[1fr_22rem]">
      <div className="space-y-2">
        <p className="text-xs text-muted-foreground">{t("drones.routeHint")}</p>
        <DroneMap
          route={r.waypoints}
          editing
          selectedWaypoint={selWp}
          onAddWaypoint={(p) => change((x) => ({ ...x, waypoints: [...x.waypoints, p] }))}
          onMoveWaypoint={(i, p) => change((x) => ({ ...x, waypoints: x.waypoints.map((w, j) => (j === i ? { ...w, ...p } : w)) }))}
          onSelectWaypoint={setSelWp}
          fitKey={route?.id ?? "new"}
          height="min(70vh, 640px)"
        />
      </div>
      <aside className="space-y-3">
        <Panel title={route ? t("drones.editRoute") : t("drones.newRoute")}>
          <Field label={t("drones.name")}>
            <input className={input} value={r.name} maxLength={120} onChange={(e) => change((x) => ({ ...x, name: e.target.value }))} />
          </Field>
          <div className="grid grid-cols-2 gap-2">
            <Field label={t("drones.heightM")}>
              <input type="number" min={2} max={500} className={input} value={r.heightM} onChange={(e) => change((x) => ({ ...x, heightM: Number(e.target.value) }))} />
            </Field>
            <Field label={t("drones.speedMs")}>
              <input type="number" min={1} max={15} step={0.5} className={input} value={r.speedMs} onChange={(e) => change((x) => ({ ...x, speedMs: Number(e.target.value) }))} />
            </Field>
          </div>
          <Field label={t("drones.finish")}>
            <select className={input} value={r.finish} onChange={(e) => change((x) => ({ ...x, finish: e.target.value as Route["finish"] }))}>
              {(["goHome", "autoLand", "noAction"] as const).map((f) => (
                <option key={f} value={f}>
                  {t(`drones.finishOpt.${f}`)}
                </option>
              ))}
            </select>
          </Field>
          <p className="text-xs text-muted-foreground">{t("drones.routeSummary", { n: r.waypoints.length, km: fmtNumber(routeLength(r.waypoints) / 1000, { maximumFractionDigits: 2 }), h: r.heightM })}</p>
          {err && <p className="text-xs text-destructive">{err}</p>}
          <div className="flex flex-wrap gap-2">
            <Button size="sm" disabled={!dirty || !r.name.trim() || save.isPending} onClick={() => save.mutate()}>
              {t("common.save")}
            </Button>
            {route && (
              <Button size="sm" variant="outline" disabled={dirty || !canExport || r.waypoints.length < 2} onClick={() => void download()} title={canExport ? undefined : t("drones.codesUnknown")}>
                <Download className="size-4" /> KMZ
              </Button>
            )}
            {route && (
              <Button
                size="sm"
                variant="ghost"
                onClick={async () => {
                  if (!window.confirm(t("drones.deleteRouteConfirm", { name: route.name }))) return;
                  await dronesCall(org, team, "DELETE", `/routes/${route.id}`);
                  await qc.invalidateQueries({ queryKey: ["drones", org] });
                  onSaved("");
                }}
              >
                <Trash2 className="size-4" />
              </Button>
            )}
          </div>
        </Panel>
        {wp && (
          <Panel title={t("drones.waypoint", { n: (selWp ?? 0) + 1 })}>
            <div className="grid grid-cols-2 gap-2">
              <Field label={t("drones.heightM")}>
                <input type="number" min={2} max={500} className={input} placeholder={String(r.heightM)} value={wp.height ?? ""} onChange={(e) => setWp({ height: e.target.value ? Number(e.target.value) : undefined })} />
              </Field>
              <Field label={t("drones.speedMs")}>
                <input type="number" min={1} max={15} className={input} placeholder={String(r.speedMs)} value={wp.speed ?? ""} onChange={(e) => setWp({ speed: e.target.value ? Number(e.target.value) : undefined })} />
              </Field>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {(["photo", "video_start", "video_stop", "hover", "gimbal"] as const).map((type) => {
                const on = wp.actions?.some((x) => x.type === type);
                return (
                  <button
                    key={type}
                    type="button"
                    onClick={() => setWp({ actions: on ? wp.actions!.filter((x) => x.type !== type) : [...(wp.actions ?? []), type === "hover" ? { type, seconds: 5 } : type === "gimbal" ? { type, pitch: -90 } : { type }] })}
                    className={cn("rounded-full border px-2.5 py-0.5 text-xs", on ? "border-transparent bg-primary text-primary-foreground" : "hover:bg-muted")}
                  >
                    {t(`drones.action.${type}`)}
                  </button>
                );
              })}
            </div>
            {wp.actions?.some((x) => x.type === "gimbal") && (
              <Field label={t("drones.gimbalPitch")}>
                <input
                  type="number"
                  min={-90}
                  max={30}
                  className={input}
                  value={wp.actions.find((x) => x.type === "gimbal")?.pitch ?? -90}
                  onChange={(e) => setWp({ actions: wp.actions!.map((x) => (x.type === "gimbal" ? { ...x, pitch: Number(e.target.value) } : x)) })}
                />
              </Field>
            )}
            <Button size="sm" variant="destructive" onClick={() => (change((x) => ({ ...x, waypoints: x.waypoints.filter((_, i) => i !== selWp) })), setSelWp(null))}>
              <Trash2 className="size-4" /> {t("common.delete")}
            </Button>
          </Panel>
        )}
      </aside>
    </div>
  );
}
