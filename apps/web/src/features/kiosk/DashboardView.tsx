import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Area, AreaChart, Bar, BarChart, CartesianGrid, Legend, Line, LineChart, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { DESIGN_PX, type DesignSize, type PlayerEnergy, type SeriesPoint, type Widget } from "@/lib/kiosk";
import { fmtNumber, locale, t } from "@/i18n";

// The generic dashboard renderer (spec v1, DECISIONS.md D11), shared by the kiosk player (/d, player
// token) and public share links (/s/{token}). Where data comes from is the caller's: `loaders`
// (a series widget's points; the Safety panels are the Safety app's pages since D76, not widgets) and, for live views, `subscribe` -- each pushed
// point is appended to its widget's line (pub.{dashboard}.{widget} over NATS for share links).
export type DashboardLoaders = {
  series: (widgetIndex: number, widget: Extract<Widget, { type: "series" }>) => Promise<SeriesPoint[]>;
  subscribe?: (widgetIndex: number, onPoint: (p: SeriesPoint) => void) => () => void;
  // Energy widget numbers (TV player only; share links don't carry energy data).
  energy?: (widget: Extract<Widget, { type: "energy" }>) => Promise<PlayerEnergy>;
};

export function DashboardView({ widgets, loaders, size }: { widgets: Widget[]; loaders: DashboardLoaders; size?: DesignSize }) {
  const cols = widgets.length === 1 ? "grid-cols-1" : widgets.length <= 4 ? "grid-cols-2" : "grid-cols-3";
  // Text sizes are container units (cqmin) of this box, so they follow the dashboard, not the window.
  const grid = (
    <div className={`grid h-full w-full gap-3 ${widgets.length > 1 ? "p-3" : ""} ${cols}`} style={{ containerType: "size" }}>
      {widgets.map((w, i) => (
        <div key={i} className="min-h-0 overflow-hidden rounded-lg">
          <WidgetView index={i} widget={w} loaders={loaders} />
        </div>
      ))}
    </div>
  );
  return size ? <DesignCanvas size={size}>{grid}</DesignCanvas> : grid;
}

// A dashboard designed for one screen size (lg/xl/2xl): laid out at exactly that many CSS pixels and
// scaled to fill the real screen (a 4K TV and a 1080p one show the same picture). A portrait screen
// gets the same size turned on its side.
export function DesignCanvas({ size, children }: { size: DesignSize; children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState<{ w: number; h: number } | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => e && setBox({ w: e.contentRect.width, h: e.contentRect.height }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const [dw, dh] = DESIGN_PX[size];
  const portrait = box ? box.h > box.w : false;
  const w = portrait ? dh : dw;
  const h = portrait ? dw : dh;
  const scale = box ? Math.min(box.w / w, box.h / h) : 0;
  return (
    <div ref={ref} className="relative h-full w-full overflow-hidden">
      {box && (
        <div className="absolute left-1/2 top-1/2" style={{ width: w, height: h, transform: `translate(-50%, -50%) scale(${scale})` }}>
          {children}
        </div>
      )}
    </div>
  );
}

function WidgetView({ index, widget, loaders }: { index: number; widget: Widget; loaders: DashboardLoaders }) {
  if (widget.type === "text")
    return (
      <div className="flex h-full flex-col justify-center bg-white/5 p-[4cqmin]">
        {widget.title && <h2 className="mb-4 text-[5cqmin] font-bold">{widget.title}</h2>}
        <p className="whitespace-pre-line text-[3.5cqmin] leading-snug text-white/90">{widget.body}</p>
      </div>
    );
  if (widget.type === "energy") return <EnergyWidget widget={widget} loaders={loaders} />;
  return <SeriesWidget index={index} widget={widget} loaders={loaders} />;
}

const kw = (n: number | null | undefined, digits = 1) => (n === null || n === undefined ? "—" : fmtNumber(n, { maximumFractionDigits: digits, minimumFractionDigits: digits }));

// Energy summary for a lobby TV (DECISIONS.md D35): power now, today and month kWh, today's demand
// curve against the contract, the last 14 days. Refreshed every minute (the API caches 1 min).
function EnergyWidget({ widget, loaders }: { widget: Extract<Widget, { type: "energy" }>; loaders: DashboardLoaders }) {
  const [data, setData] = useState<PlayerEnergy | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!loaders.energy) return;
    let cancelled = false;
    const load = () =>
      loaders.energy!(widget)
        .then((d) => {
          if (cancelled) return;
          setData(d);
          setFailed(false);
        })
        .catch(() => !cancelled && setFailed(true));
    load();
    const id = setInterval(load, 60_000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [widget, loaders]);

  if (!loaders.energy) return <div className="flex h-full items-center justify-center bg-white/5 text-white/50">{t("kiosk.energy.unavailable")}</div>;
  const kpis = data
    ? [
        { label: t("kiosk.energy.powerNow"), value: kw(data.now.powerKw), unit: "kW" },
        { label: t("kiosk.energy.today"), value: kw(data.now.todayKwh, 0), unit: "kWh" },
        { label: t("kiosk.energy.month"), value: kw(data.month.kwh, 0), unit: "kWh" },
        { label: t("kiosk.energy.peak"), value: kw(data.demand.monthMaxKw), unit: "kW" },
      ]
    : [];
  return (
    <div className="flex h-full flex-col gap-[2cqmin] bg-white/5 p-[3cqmin]">
      <div className="flex items-baseline justify-between gap-4">
        <h2 className="text-[4cqmin] font-bold">{widget.title}</h2>
        {data && (
          <span className="flex items-center gap-2 text-[1.8cqmin] text-white/60">
            <span className={`size-[1.4cqmin] rounded-full ${data.status.online ? "bg-emerald-400" : "bg-white/30"}`} />
            {t("kiosk.energy.meters", { n: data.meters })} · {new Date(data.updatedAt).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" })}
          </span>
        )}
      </div>
      {!data ? (
        <p className="m-auto text-[2.5cqmin] text-white/50">{failed ? t("kiosk.energy.failed") : t("common.loading")}</p>
      ) : data.meters === 0 ? (
        <p className="m-auto text-[2.5cqmin] text-white/50">{t("kiosk.energy.noMeters")}</p>
      ) : (
        <>
          <div className="grid grid-cols-4 gap-[2cqmin]">
            {kpis.map((k) => (
              <div key={k.label} className="rounded-lg bg-white/5 p-[2cqmin]">
                <div className="text-[1.8cqmin] uppercase tracking-wide text-white/60">{k.label}</div>
                <div className="mt-1 text-[5.5cqmin] font-bold tabular-nums leading-none">
                  {k.value} <span className="text-[2.2cqmin] font-normal text-white/60">{k.unit}</span>
                </div>
              </div>
            ))}
          </div>
          <div className="grid min-h-0 flex-1 grid-cols-5 gap-[2cqmin]">
            <div className="col-span-3 flex min-h-0 flex-col rounded-lg bg-white/5 p-[2cqmin]">
              <div className="mb-1 text-[2cqmin] text-white/70">{t("kiosk.energy.demandToday")}</div>
              <div className="min-h-0 flex-1">
                <ResponsiveContainer width="100%" height="100%">
                  <AreaChart data={data.demand.today}>
                    <CartesianGrid stroke="#ffffff14" vertical={false} />
                    <XAxis dataKey="t" type="number" scale="time" domain={["dataMin", "dataMax"]} tickFormatter={(v) => new Date(v).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" })} stroke="#ffffff80" />
                    <YAxis stroke="#ffffff80" width={50} />
                    {data.contractedDemandKw && <ReferenceLine y={data.contractedDemandKw} stroke="#f87171" strokeDasharray="6 4" />}
                    <Area type="monotone" dataKey="kw" stroke="#38bdf8" fill="#38bdf833" strokeWidth={2} isAnimationActive={false} />
                  </AreaChart>
                </ResponsiveContainer>
              </div>
            </div>
            <div className="col-span-2 flex min-h-0 flex-col rounded-lg bg-white/5 p-[2cqmin]">
              <div className="mb-1 text-[2cqmin] text-white/70">{t("kiosk.energy.last14")}</div>
              <div className="min-h-0 flex-1">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={data.daily}>
                    <XAxis dataKey="day" tickFormatter={(d: string) => d.slice(8)} stroke="#ffffff80" />
                    <YAxis stroke="#ffffff80" width={50} />
                    <Bar dataKey="kwh" fill="#a3e635" isAnimationActive={false} />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

const LINE_COLORS = ["#38bdf8", "#f472b6", "#a3e635", "#fbbf24", "#c084fc", "#2dd4bf", "#fb7185", "#60a5fa", "#facc15", "#4ade80", "#e879f9", "#f97316"];

function SeriesWidget({ index, widget, loaders }: { index: number; widget: Extract<Widget, { type: "series" }>; loaders: DashboardLoaders }) {
  const [points, setPoints] = useState<SeriesPoint[] | null>(null);
  useEffect(() => {
    let cancelled = false;
    const load = () =>
      loaders
        .series(index, widget)
        .then((p) => !cancelled && setPoints(p))
        .catch(() => !cancelled && setPoints((prev) => prev ?? []));
    load();
    // With a live feed, a periodic full reload only trims the window; without one it is the update.
    const t = setInterval(load, loaders.subscribe ? 5 * 60_000 : 60_000);
    const unsubscribe = loaders.subscribe?.(index, (p) => {
      if (cancelled) return;
      const cutoff = Date.now() - widget.minutes * 60_000;
      setPoints((prev) => [...(prev ?? []).filter((x) => x.t >= cutoff), p]);
    });
    return () => {
      cancelled = true;
      clearInterval(t);
      unsubscribe?.();
    };
  }, [index, widget, loaders]);

  // Wide format for recharts: one row per timestamp, one column per sensor.
  const { rows, keys } = useMemo(() => {
    const byT = new Map<number, Record<string, number>>();
    const ks = new Set<string>();
    for (const p of points ?? []) {
      if (p.v === null) continue;
      const k = `${p.sensor_type} (${p.sensor_id.slice(-4)})`;
      ks.add(k);
      const row = byT.get(p.t) ?? { t: p.t };
      row[k] = p.v;
      byT.set(p.t, row);
    }
    return { rows: [...byT.values()].sort((a, b) => a.t - b.t), keys: [...ks] };
  }, [points]);

  return (
    <div className="flex h-full flex-col bg-white/5 p-4">
      <h2 className="mb-2 text-[3cqmin] font-semibold">{widget.title}</h2>
      {points === null ? (
        <p className="m-auto text-white/50">{t("common.loading")}</p>
      ) : rows.length === 0 ? (
        <p className="m-auto text-white/50">{t("kiosk.noData", { n: widget.minutes })}</p>
      ) : (
        <div className="min-h-0 flex-1">
          <ResponsiveContainer width="100%" height="100%">
            <LineChart data={rows}>
              <CartesianGrid stroke="#ffffff1a" />
              <XAxis dataKey="t" type="number" domain={["dataMin", "dataMax"]} scale="time" tickFormatter={(t) => new Date(t).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" })} stroke="#ffffff80" />
              <YAxis stroke="#ffffff80" width={60} />
              <Tooltip labelFormatter={(t) => new Date(Number(t)).toLocaleString(locale)} contentStyle={{ background: "#0b1220", border: "1px solid #ffffff33" }} />
              <Legend />
              {keys.map((k, i) => (
                <Line key={k} type="monotone" dataKey={k} stroke={LINE_COLORS[i % LINE_COLORS.length]} dot={false} strokeWidth={2} isAnimationActive={false} connectNulls />
              ))}
            </LineChart>
          </ResponsiveContainer>
        </div>
      )}
    </div>
  );
}
