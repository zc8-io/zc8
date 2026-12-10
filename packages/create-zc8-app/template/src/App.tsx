import { useEffect, useMemo, useState } from "react";
import { createClient, type Device, type SensorType } from "./zc8";

// A stand-alone zc8 app: no sign-in of its own. It reads with a publishable key (read-only, limited to the devices
// and origins the key lists); the SDK trades it for 15-minute tokens. Edit freely -- this is your app.
const zc8 = createClient({ url: import.meta.env.VITE_ZC8_URL, publishableKey: import.meta.env.VITE_ZC8_KEY });

type Point = { t: number; v: number };

export function App() {
  const [devices, setDevices] = useState<Device[]>([]);
  const [types, setTypes] = useState<Record<string, SensorType>>({});
  const [selected, setSelected] = useState<string | null>(null);
  const [values, setValues] = useState<Record<string, Point[]>>({});
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    Promise.all([zc8.devices(), zc8.sensorTypes()])
      .then(([d, st]) => {
        setDevices(d);
        setTypes(Object.fromEntries(st.map((s) => [s.code, s])));
        setSelected(d[0]?.id ?? null);
      })
      .catch((e) => setError(String(e.message ?? e)));
  }, []);

  const device = useMemo(() => devices.find((d) => d.id === selected), [devices, selected]);

  // last 24 h as hourly buckets, then live readings appended as they arrive
  useEffect(() => {
    if (!device) return;
    let cancelled = false;
    setValues({});
    const sensorTypes = device.sensorTypes.slice(0, 12);
    if (sensorTypes.length)
      zc8
        .series(device.id, { types: sensorTypes, from: Date.now() - 86_400_000, points: 48 })
        .then((s) => !cancelled && setValues(Object.fromEntries(Object.entries(s.series).map(([k, b]) => [k, b.map((x) => ({ t: x.t, v: x.avg }))]))))
        .catch((e) => setError(String(e.message ?? e)));
    const stop = zc8.live([device.id], (r) => setValues((cur) => ({ ...cur, [r.sensorType]: [...(cur[r.sensorType] ?? []), { t: r.t, v: r.value }].slice(-200) })));
    return () => {
      cancelled = true;
      stop();
    };
  }, [device]);

  return (
    <main>
      <h1>My zc8 app</h1>
      <p className="muted">Devices, their newest values and the last 24 hours, updating live.</p>
      {error && <p className="error">{error}</p>}
      <div className="layout">
        <nav className="list">
          {devices.map((d) => (
            <button key={d.id} aria-pressed={d.id === selected} onClick={() => setSelected(d.id)}>
              <strong>{d.model}</strong>
              <div className="muted">{d.serial ?? d.devEui ?? d.id.slice(0, 8)}</div>
            </button>
          ))}
          {!devices.length && !error && <p className="muted">Loading…</p>}
        </nav>
        <section className="cards">
          {Object.entries(values).map(([code, pts]) => {
            const last = pts.at(-1);
            const unit = types[code]?.unit ?? "";
            return (
              <div className="card" key={code}>
                <div className="muted">{code}</div>
                <div className="value">
                  {last ? Number(last.v.toFixed(2)) : "—"} <span className="muted">{unit}</span>
                </div>
                <Sparkline points={pts} />
              </div>
            );
          })}
          {device && !Object.keys(values).length && <p className="muted">No readings in the last 24 hours.</p>}
        </section>
      </div>
    </main>
  );
}

function Sparkline({ points }: { points: Point[] }) {
  if (points.length < 2) return null;
  const xs = points.map((p) => p.t), ys = points.map((p) => p.v);
  const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  const d = points.map((p, i) => `${i ? "L" : "M"}${((p.t - x0) / (x1 - x0 || 1)) * 100},${38 - ((p.v - y0) / (y1 - y0 || 1)) * 36}`).join(" ");
  return (
    <svg viewBox="0 0 100 40" preserveAspectRatio="none" aria-hidden>
      <path d={d} fill="none" stroke="var(--accent)" strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}
