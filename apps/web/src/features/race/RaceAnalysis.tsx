import { useMemo, useState, type DragEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { Check, Flag, FolderOpen, GripVertical, Info, ListChecks, Timer, Upload, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { fetchChannels, fetchRaceData, fetchSessions, type RaceSession } from "@/lib/race";
import { fmtDateTime, fmtNumber, fmtTime, t } from "@/i18n";
import {
  LAT,
  LON,
  defaultBeacon,
  defaultChannels,
  deltaTrace,
  detectLaps,
  distanceTrack,
  find,
  fmtLap,
  fromColumns,
  lowerIndex,
  parseDelimited,
  stats,
  valueAt,
  type Beacon,
  type Channel,
  type Lap,
  type Session,
  type View,
} from "./data";
import { SignalChart, type Trace } from "@/components/charts/SignalChart";
import { TrackMap } from "./TrackMap";

// Race analysis (/{org}/{team}/race; DECISIONS.md D26): i2 Pro / Catapult-style analysis of a
// vehicle's logged CAN telemetry or an imported log file -- synced gesture charts, GPS track map,
// laps from a start/finish beacon, lap overlays by distance with a delta-time trace.

const PALETTE = ["#38bdf8", "#f97316", "#a78bfa", "#22c55e", "#f43f5e", "#eab308", "#14b8a6", "#e879f9"];
const SPEED = ["gps_speed", "ground_speed", "speed", "vehicle_speed"];
const RPM = ["engine_rpm", "rpm"];
const MAX_LOAD_MS = 3 * 3_600_000;

function unitOf(name: string) {
  if (/speed/.test(name)) return "km/h";
  if (/rpm/.test(name)) return "rpm";
  if (/throttle|duty|load|level/.test(name)) return "%";
  if (/pressure/.test(name)) return "bar";
  if (/temp/.test(name)) return "°C";
  if (/g_force|_g$|lateral_g|longitudinal_g/.test(name)) return "g";
  if (/angle|heading|timing/.test(name)) return "°";
  if (/voltage/.test(name)) return "V";
  if (/current/.test(name)) return "A";
  if (/position/.test(name)) return "mm";
  return "";
}
const pretty = (name: string) => name.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

export function RaceAnalysis({ org }: { org: string }) {
  const [session, setSession] = useState<Session | null>(null);
  return session ? <Analysis key={session.label} session={session} onClose={() => setSession(null)} /> : <Loader org={org} onLoad={setSession} />;
}

// ---------------------------------------------------------------------------------------------
// Loading: a logged session from the API, or a dropped/imported log file.

function Loader({ org, onLoad }: { org: string; onLoad: (s: Session) => void }) {
  const { data, isPending, error } = useQuery({ queryKey: ["race", org, "sessions"], queryFn: () => fetchSessions(org) });
  const [picked, setPicked] = useState<RaceSession | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [over, setOver] = useState(false);

  const readFile = (file: File) => {
    setFileError(null);
    file
      .text()
      .then((text) => {
        const s = parseDelimited(file.name, text);
        if (!s.channels.size) throw new Error(t("race.noChannels"));
        onLoad(s);
      })
      .catch((e: Error) => setFileError(e.message));
  };

  return (
    <main className="mx-auto w-full max-w-5xl p-6 md:p-8">
      <h1 className="flex items-center gap-2 text-xl font-bold">
        <Flag className="size-5 text-primary" /> {t("apps.race")}
      </h1>
      <p className="mb-6 text-sm text-muted-foreground">{t("race.intro")}</p>
      <div className="grid gap-4 lg:grid-cols-2">
        <section className="rounded-xl border bg-card p-4 shadow-xs">
          <h2 className="mb-3 flex items-center gap-2 font-semibold">
            <FolderOpen className="size-4 text-primary" /> {t("race.logged")}
          </h2>
          {isPending && <p className="text-sm text-muted-foreground">{t("common.loading")}</p>}
          {error && <p className="text-sm text-destructive">{error.message}</p>}
          {data && !data.available && <p className="text-sm text-muted-foreground">{t("race.noLogging", { reason: data.reason ?? "" })}</p>}
          {data?.available && data.sessions.length === 0 && <p className="text-sm text-muted-foreground">{t("race.noSessions")}</p>}
          {picked ? (
            <ChannelStep org={org} session={picked} onBack={() => setPicked(null)} onLoad={onLoad} />
          ) : (
            <ul className="max-h-96 divide-y overflow-y-auto">
              {data?.sessions.map((s) => {
                const ms = Date.parse(s.end) - Date.parse(s.start);
                return (
                  <li key={`${s.deviceId}-${s.start}`} className="flex items-center justify-between gap-2 py-2 text-sm">
                    <span>
                      <span className="font-medium">{fmtDateTime(s.start)}</span>
                      <span className="block text-xs text-muted-foreground">
                        {s.deviceId} · {Math.round(ms / 60_000)} min · {fmtNumber(s.samples)} {t("race.samples")}
                      </span>
                    </span>
                    <Button size="sm" variant="outline" onClick={() => setPicked(s)}>
                      {t("common.open")}
                    </Button>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        <section
          className={`flex flex-col rounded-xl border-2 border-dashed p-4 transition-colors ${over ? "border-primary bg-primary/5" : "bg-card"}`}
          onDragOver={(e) => {
            e.preventDefault();
            setOver(true);
          }}
          onDragLeave={() => setOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setOver(false);
            const f = e.dataTransfer.files[0];
            if (f) readFile(f);
          }}
        >
          <h2 className="mb-3 flex items-center gap-2 font-semibold">
            <Upload className="size-4 text-primary" /> {t("race.import")}
          </h2>
          <div className="flex flex-1 flex-col items-center justify-center gap-3 py-8 text-center">
            <Upload className="size-10 text-muted-foreground" />
            <p className="text-sm text-muted-foreground">{t("race.dropHere")}</p>
            <label className="cursor-pointer rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-primary/90">
              {t("race.chooseFile")}
              <input type="file" accept=".csv,.tsv,.txt" className="hidden" onChange={(e) => e.target.files?.[0] && readFile(e.target.files[0])} />
            </label>
            <p className="max-w-sm text-xs text-muted-foreground">{t("race.fileHelp")}</p>
            {fileError && <p className="text-sm text-destructive">{fileError}</p>}
          </div>
        </section>
      </div>
    </main>
  );
}

function ChannelStep({ org, session, onBack, onLoad }: { org: string; session: RaceSession; onBack: () => void; onLoad: (s: Session) => void }) {
  const from = session.start;
  const to = new Date(Math.min(Date.parse(session.end), Date.parse(session.start) + MAX_LOAD_MS)).toISOString();
  const { data: channels, isPending } = useQuery({ queryKey: ["race", org, "channels", session.deviceId, from, to], queryFn: () => fetchChannels(org, session.deviceId, from, to) });
  const [picked, setPicked] = useState<Set<string> | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const names = channels?.map((c) => c.channel) ?? [];
  const defaults = useMemo(() => {
    const s = new Set([...LAT, ...LON, ...SPEED, ...RPM, "throttle_position", "brake_pressure_front", "steering_angle", "g_force_lateral", "g_force_longitudinal", "gear"].filter((n) => names.includes(n)));
    return s.size ? s : new Set(names.slice(0, 8));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [channels]);
  const sel = picked ?? defaults;

  return (
    <div className="flex flex-col gap-3">
      <button type="button" className="self-start text-sm text-muted-foreground hover:underline" onClick={onBack}>
        ← {fmtDateTime(session.start)} · {session.deviceId}
      </button>
      {Date.parse(session.end) - Date.parse(session.start) > MAX_LOAD_MS && <p className="text-xs text-muted-foreground">{t("race.first3h")}</p>}
      {isPending ? (
        <p className="text-sm text-muted-foreground">{t("common.loading")}</p>
      ) : (
        <ul className="max-h-64 overflow-y-auto rounded border p-1 text-sm">
          {channels?.map((c) => (
            <li key={c.channel}>
              <label className="flex items-center gap-2 rounded px-2 py-0.5 hover:bg-muted">
                <input
                  type="checkbox"
                  checked={sel.has(c.channel)}
                  onChange={(e) => {
                    const next = new Set(sel);
                    if (e.target.checked) next.add(c.channel);
                    else next.delete(c.channel);
                    setPicked(next);
                  }}
                />
                <span className="flex-1">{c.channel}</span>
                <span className="text-xs text-muted-foreground">{c.message} · {fmtNumber(c.samples)}</span>
              </label>
            </li>
          ))}
        </ul>
      )}
      {error && <p className="text-sm text-destructive">{error}</p>}
      <Button
        disabled={!sel.size || loading}
        onClick={async () => {
          setLoading(true);
          setError(null);
          try {
            const res = await fetchRaceData(org, session.deviceId, from, to, [...sel]);
            onLoad(fromColumns(`${session.deviceId} · ${fmtDateTime(session.start)}`, res.channels));
          } catch (e) {
            setError((e as Error).message);
            setLoading(false);
          }
        }}
      >
        {loading ? t("common.loading") : t("race.load", { n: sel.size })}
      </Button>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// Analysis.

function Analysis({ session, onClose }: { session: Session; onClose: () => void }) {
  const allNames = useMemo(() => [...session.channels.keys()].filter((n) => !LAT.includes(n) && !LON.includes(n)).sort(), [session]);
  const [shown, setShown] = useState<string[]>(() => defaultChannels(session));
  const [beacon, setBeacon] = useState<Beacon | null>(() => defaultBeacon(session));
  const laps = useMemo(() => detectLaps(session, beacon), [session, beacon]);
  const dist = useMemo(() => distanceTrack(session), [session]);
  const best = useMemo(() => (laps.length > 1 ? laps.reduce((a, b) => (b.time < a.time ? b : a)) : laps[0]!), [laps]);
  const [mode, setMode] = useState<"time" | "laps">("time");
  const [overlay, setOverlay] = useState<number[]>([]);
  const [refLap, setRefLap] = useState<number | null>(null);
  const ref = useMemo(() => laps.find((l) => l.n === (refLap ?? best.n)) ?? best, [laps, refLap, best]);
  const overlaid = useMemo(() => laps.filter((l) => overlay.includes(l.n) || l.n === ref.n), [laps, overlay, ref]);
  const lapMode = mode === "laps" && !!dist;
  const speed = find(session, SPEED);
  const rpm = find(session, RPM);

  const timeFull: View = [0, (session.t1 - session.t0) / 1000];
  const lapLength = useMemo(() => {
    if (!dist) return 1;
    return Math.max(...overlaid.map((l) => (valueAt(dist, l.end) ?? 0) - (valueAt(dist, l.start) ?? 0)), 1);
  }, [dist, overlaid]);
  const full: View = lapMode ? [0, lapLength] : timeFull;
  const [timeView, setTimeView] = useState<View>(timeFull);
  const [lapView, setLapView] = useState<View | null>(null);
  const view = lapMode ? (lapView ?? full) : timeView;
  const setView = (v: View) => (lapMode ? setLapView(v) : setTimeView(v));
  const [cursor, setCursor] = useState<number | null>(null);

  // x arrays: seconds from start (time mode) or meters into the lap (lap mode), cached per channel.
  const timeX = useMemo(() => {
    const m = new Map<string, Float64Array>();
    for (const [n, c] of session.channels) m.set(n, Float64Array.from(c.t, (tt) => (tt - session.t0) / 1000));
    return m;
  }, [session]);
  // Each shown channel cut per overlaid lap, x = meters into the lap.
  const lapSlices = useMemo(() => {
    const out = new Map<string, { x: Float64Array; y: Float64Array }>();
    if (!lapMode || !dist) return out;
    for (const name of shown) {
      const c = session.channels.get(name);
      if (!c) continue;
      for (const lap of overlaid) {
        const a = Math.max(0, lowerIndex(c.t, lap.start));
        const d0 = valueAt(dist, lap.start) ?? 0;
        const xs: number[] = [];
        const ys: number[] = [];
        for (let i = a; i < c.t.length && c.t[i]! <= lap.end; i++) {
          if (c.t[i]! < lap.start) continue;
          const d = valueAt(dist, c.t[i]!);
          if (d !== null) {
            xs.push(d - d0);
            ys.push(c.v[i]!);
          }
        }
        out.set(`${name}|${lap.n}`, { x: Float64Array.from(xs), y: Float64Array.from(ys) });
      }
    }
    return out;
  }, [lapMode, dist, shown, overlaid, session]);
  const lapSlice = (c: Channel, lap: Lap) => lapSlices.get(`${c.name}|${lap.n}`) ?? { x: new Float64Array(), y: new Float64Array() };

  const tracesFor = (name: string, idx: number): Trace[] => {
    const c = session.channels.get(name);
    if (!c) return [];
    if (!lapMode) return [{ label: name, color: PALETTE[idx % PALETTE.length]!, x: timeX.get(name)!, y: c.v }];
    return overlaid.map((l, i) => ({ label: `L${l.n}`, color: l.n === ref.n ? "#e2e8f0" : PALETTE[i % PALETTE.length]!, ...lapSlice(c, l) }));
  };
  const deltas: Trace[] = lapMode && dist ? overlaid.filter((l) => l.n !== ref.n).map((l, i) => ({ label: `L${l.n}`, color: PALETTE[i % PALETTE.length]!, ...deltaTrace(dist, l, ref) })) : [];

  // Cursor in absolute time, for the track map and the readout.
  const cursorT = useMemo(() => {
    if (cursor === null) return null;
    if (!lapMode || !dist) return session.t0 + cursor * 1000;
    const d0 = valueAt(dist, ref.start) ?? 0;
    const target = d0 + cursor;
    let lo = Math.max(0, lowerIndex(dist.t, ref.start));
    let hi = Math.max(lo, lowerIndex(dist.t, ref.end));
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (dist.v[mid]! < target) lo = mid + 1;
      else hi = mid;
    }
    return dist.t[lo] ?? null;
  }, [cursor, lapMode, dist, ref, session.t0]);
  const mapWindow: [number, number] = lapMode ? [ref.start, ref.end] : [session.t0 + view[0] * 1000, session.t0 + view[1] * 1000];
  const xFormat = lapMode ? (x: number) => `${fmtNumber(x, { maximumFractionDigits: 0 })} m` : (x: number) => fmtTime(session.t0 + x * 1000, { hour: "2-digit", minute: "2-digit", second: "2-digit" });

  const [dragFrom, setDragFrom] = useState<number | null>(null);
  const reorder = (to: number) => {
    if (dragFrom === null || dragFrom === to) return;
    const next = [...shown];
    const [m] = next.splice(dragFrom, 1);
    next.splice(to, 0, m!);
    setShown(next);
    setDragFrom(null);
  };

  return (
    <main className="flex w-full flex-col gap-3 p-3 md:p-4">
      <header className="flex flex-wrap items-center gap-2">
        <Flag className="size-5 text-primary" />
        <h1 className="font-semibold">{session.label}</h1>
        <span className="text-xs text-muted-foreground">
          {t("race.summary", { laps: laps.length, best: fmtLap(best.time), ch: session.channels.size })}
        </span>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <div className="flex rounded-md border p-0.5 text-sm">
            {(["time", "laps"] as const).map((m) => (
              <button
                key={m}
                type="button"
                disabled={m === "laps" && !dist}
                onClick={() => {
                  setMode(m);
                  setCursor(null);
                }}
                className={`rounded px-2.5 py-1 disabled:opacity-40 ${mode === m ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground"}`}
              >
                {t(`race.mode.${m}`)}
              </button>
            ))}
          </div>
          <ChannelPicker all={allNames} shown={shown} onChange={setShown} />
          <Popover>
            <PopoverTrigger render={<Button size="sm" variant="ghost" aria-label={t("race.gestures")} />}>
              <Info className="size-4" />
            </PopoverTrigger>
            <PopoverContent align="end" className="w-80 text-sm">
              <p className="mb-2 font-semibold">{t("race.gestures")}</p>
              <ul className="space-y-1 text-muted-foreground">
                {(["wheel", "drag", "shift", "dbl", "pinch", "keys", "map"] as const).map((k) => (
                  <li key={k}>{t(`race.g.${k}`)}</li>
                ))}
              </ul>
            </PopoverContent>
          </Popover>
          <Button size="sm" variant="outline" onClick={onClose}>
            <X className="size-4" /> {t("race.close")}
          </Button>
        </div>
      </header>

      <div className="grid gap-3 xl:grid-cols-[minmax(0,1fr)_380px]">
        <section className="min-w-0 rounded-xl border bg-card p-2 shadow-xs">
          {lapMode && <p className="px-2 pb-1 text-xs text-muted-foreground">{t("race.overlayHelp", { ref: ref.n })}</p>}
          {shown.map((name, i) => (
            <div
              key={name}
              onDragOver={(e: DragEvent) => e.preventDefault()}
              onDrop={() => reorder(i)}
              className={`flex items-start gap-1 border-b last:border-0 ${dragFrom === i ? "opacity-50" : ""}`}
            >
              <span draggable onDragStart={() => setDragFrom(i)} onDragEnd={() => setDragFrom(null)} className="mt-1 cursor-grab text-muted-foreground" title={t("dash.drag")}>
                <GripVertical className="size-4" />
              </span>
              <div className="min-w-0 flex-1">
                <SignalChart
                  title={pretty(name)}
                  unit={unitOf(name)}
                  traces={tracesFor(name, i)}
                  view={view}
                  full={full}
                  onView={setView}
                  cursor={cursor}
                  onCursor={setCursor}
                  xFormat={xFormat}
                  showX={i === shown.length - 1 && !deltas.length}
                  markers={lapMode ? [] : laps.map((l) => (l.start - session.t0) / 1000)}
                />
              </div>
            </div>
          ))}
          {deltas.length > 0 && (
            <div className="pl-5">
              <SignalChart title={t("race.delta", { ref: ref.n })} unit="s" traces={deltas} view={view} full={full} onView={setView} cursor={cursor} onCursor={setCursor} xFormat={xFormat} showX zeroLine />
            </div>
          )}
          {shown.length === 0 && <p className="p-6 text-center text-sm text-muted-foreground">{t("race.pickChannels")}</p>}
        </section>

        <aside className="flex min-w-0 flex-col gap-3">
          <section className="rounded-xl border bg-card p-3 shadow-xs">
            <div className="mb-2 flex items-center justify-between text-sm">
              <span className="font-semibold">{t("race.track")}</span>
              <span className="text-xs text-muted-foreground">{t("race.trackHelp")}</span>
            </div>
            <TrackMap session={session} window={mapWindow} cursorT={cursorT} beacon={beacon} onBeacon={setBeacon} colorBy={speed} />
            {cursorT !== null && (
              <div className="mt-2 grid grid-cols-2 gap-x-3 text-xs tabular-nums">
                {shown.slice(0, 8).map((n) => {
                  const v = valueAt(session.channels.get(n)!, cursorT);
                  return (
                    <div key={n} className="flex justify-between gap-2">
                      <span className="truncate text-muted-foreground">{pretty(n)}</span>
                      <span>{v === null ? "—" : fmtNumber(v, { maximumFractionDigits: 2 })}</span>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          <section className="rounded-xl border bg-card p-3 shadow-xs">
            <h2 className="mb-2 flex items-center gap-2 text-sm font-semibold">
              <Timer className="size-4 text-primary" /> {t("race.laps")}
            </h2>
            <div className="max-h-80 overflow-y-auto">
              <table className="w-full text-xs tabular-nums">
                <thead className="sticky top-0 bg-card">
                  <tr className="text-left text-muted-foreground">
                    <th className="py-1 font-medium">#</th>
                    <th className="py-1 font-medium">{t("race.lapTime")}</th>
                    <th className="py-1 text-right font-medium">Δ</th>
                    <th className="py-1 text-right font-medium">{t("race.vmax")}</th>
                    <th className="py-1 text-right font-medium">{t("race.rpmMax")}</th>
                    <th className="py-1 text-center font-medium" title={t("race.overlay")}>
                      <ListChecks className="mx-auto size-3.5" />
                    </th>
                    <th className="py-1 text-center font-medium">{t("race.ref")}</th>
                  </tr>
                </thead>
                <tbody>
                  {laps.map((l) => {
                    const isBest = l.n === best.n && laps.length > 1;
                    return (
                      <tr
                        key={l.n}
                        className={`cursor-pointer border-t hover:bg-muted/60 ${isBest ? "text-violet-600 dark:text-violet-300" : ""}`}
                        onClick={() => {
                          setMode("time");
                          setTimeView([(l.start - session.t0) / 1000, (l.end - session.t0) / 1000]);
                        }}
                      >
                        <td className="py-1">{l.n}</td>
                        <td className="py-1 font-medium">{fmtLap(l.time)}</td>
                        <td className="py-1 text-right">{isBest ? "—" : `+${((l.time - best.time) / 1000).toFixed(3)}`}</td>
                        <td className="py-1 text-right">{fmtNumber(stats(speed, l.start, l.end)?.max ?? NaN, { maximumFractionDigits: 0 })}</td>
                        <td className="py-1 text-right">{fmtNumber(stats(rpm, l.start, l.end)?.max ?? NaN, { maximumFractionDigits: 0 })}</td>
                        <td className="py-1 text-center" onClick={(e) => e.stopPropagation()}>
                          <input
                            type="checkbox"
                            disabled={!dist}
                            checked={overlay.includes(l.n) || l.n === ref.n}
                            onChange={(e) => {
                              setOverlay(e.target.checked ? [...overlay, l.n] : overlay.filter((x) => x !== l.n));
                              setMode("laps");
                              setLapView(null);
                            }}
                            aria-label={t("race.overlay")}
                          />
                        </td>
                        <td className="py-1 text-center" onClick={(e) => e.stopPropagation()}>
                          <input type="radio" name="ref-lap" checked={l.n === ref.n} onChange={() => setRefLap(l.n)} aria-label={t("race.ref")} />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            {!beacon && <p className="mt-2 text-xs text-muted-foreground">{t("race.noGps")}</p>}
          </section>
        </aside>
      </div>
    </main>
  );
}

function ChannelPicker({ all, shown, onChange }: { all: string[]; shown: string[]; onChange: (s: string[]) => void }) {
  const [q, setQ] = useState("");
  const list = all.filter((n) => !q || n.includes(q.toLowerCase()));
  return (
    <Popover>
      <PopoverTrigger render={<Button size="sm" variant="outline" />}>
        <ListChecks className="size-4" /> {t("race.channels", { n: shown.length })}
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80 p-0">
        <div className="border-b p-2">
          <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder={t("common.search")} className="w-full rounded border bg-background px-2 py-1 text-sm" />
        </div>
        <ul className="max-h-80 overflow-y-auto p-1">
          {list.map((n) => {
            const on = shown.includes(n);
            return (
              <li key={n}>
                <button
                  type="button"
                  onClick={() => onChange(on ? shown.filter((x) => x !== n) : [...shown, n])}
                  className="flex w-full items-center gap-2 rounded px-2 py-1 text-left text-sm hover:bg-muted"
                >
                  <span className={`flex size-4 items-center justify-center rounded border ${on ? "border-primary bg-primary text-primary-foreground" : ""}`}>{on && <Check className="size-3" />}</span>
                  <span className="flex-1">{pretty(n)}</span>
                  <span className="text-xs text-muted-foreground">{unitOf(n)}</span>
                </button>
              </li>
            );
          })}
        </ul>
      </PopoverContent>
    </Popover>
  );
}
