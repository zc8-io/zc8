import { useEffect, useMemo, useRef, useState } from "react";
import { LAT, LON, find, lowerIndex, valueAt, type Beacon, type Channel, type Session } from "./data";

// GPS track (DECISIONS.md D26): the whole session faint, the analysed window (current zoom or
// selected lap) colored by speed, the cursor of the charts as a dot, and the start/finish beacon.
// Click sets the beacon (laps are re-detected); wheel zooms, drag pans, double-click fits.

type Props = { session: Session; window: [number, number]; cursorT: number | null; beacon: Beacon | null; onBeacon: (b: Beacon) => void; colorBy: Channel | undefined };

export function TrackMap({ session, window: win, cursorT, beacon, onBeacon, colorBy }: Props) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [size, setSize] = useState({ w: 360, h: 300 });
  const [zoom, setZoom] = useState({ k: 1, x: 0, y: 0 });
  const dragFrom = useRef<{ x: number; y: number; zx: number; zy: number; moved: boolean } | null>(null);
  const lat = find(session, LAT);
  const lon = find(session, LON);

  // Local metric projection around the track's center.
  const proj = useMemo(() => {
    if (!lat || !lon) return null;
    let a = Infinity;
    let b = -Infinity;
    let c = Infinity;
    let d = -Infinity;
    const xs = new Float64Array(lat.t.length);
    const ys = new Float64Array(lat.t.length);
    const lat0 = lat.v[Math.floor(lat.v.length / 2)]!;
    const k = Math.cos((lat0 * Math.PI) / 180);
    for (let i = 0; i < lat.t.length; i++) {
      const lo = valueAt(lon, lat.t[i]!);
      xs[i] = (lo ?? NaN) * k;
      ys[i] = lat.v[i]!;
      if (Number.isFinite(xs[i]!)) {
        a = Math.min(a, xs[i]!);
        b = Math.max(b, xs[i]!);
        c = Math.min(c, ys[i]!);
        d = Math.max(d, ys[i]!);
      }
    }
    return { xs, ys, bounds: { x0: a, x1: b, y0: c, y1: d }, k };
  }, [lat, lon]);

  useEffect(() => {
    const el = canvas.current?.parentElement;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setSize({ w: Math.max(200, Math.floor(e!.contentRect.width)), h: 300 }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const toPx = useMemo(() => {
    if (!proj) return null;
    const { x0, x1, y0, y1 } = proj.bounds;
    const s = Math.min((size.w - 30) / (x1 - x0 || 1e-9), (size.h - 30) / (y1 - y0 || 1e-9)) * zoom.k;
    const cx = (x0 + x1) / 2;
    const cy = (y0 + y1) / 2;
    return {
      x: (x: number) => size.w / 2 + (x - cx) * s + zoom.x,
      y: (y: number) => size.h / 2 - (y - cy) * s + zoom.y,
      inv: (px: number, py: number) => ({ x: (px - size.w / 2 - zoom.x) / s + cx, y: -(py - size.h / 2 - zoom.y) / s + cy }),
    };
  }, [proj, size, zoom]);

  useEffect(() => {
    const c = canvas.current;
    if (!c || !proj || !toPx || !lat) return;
    const dpr = globalThis.devicePixelRatio || 1;
    c.width = size.w * dpr;
    c.height = size.h * dpr;
    const g = c.getContext("2d")!;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, size.w, size.h);
    const css = getComputedStyle(document.documentElement);
    const muted = css.getPropertyValue("--muted-foreground").trim() || "#888";
    // whole track
    g.strokeStyle = muted;
    g.globalAlpha = 0.35;
    g.lineWidth = 3;
    g.beginPath();
    let started = false;
    for (let i = 0; i < proj.xs.length; i++) {
      if (!Number.isFinite(proj.xs[i]!)) continue;
      if (!started) g.moveTo(toPx.x(proj.xs[i]!), toPx.y(proj.ys[i]!));
      else g.lineTo(toPx.x(proj.xs[i]!), toPx.y(proj.ys[i]!));
      started = true;
    }
    g.stroke();
    g.globalAlpha = 1;
    // analysed window, colored by speed (blue slow -> red fast)
    const a = Math.max(1, lowerIndex(lat.t, win[0]));
    const b = Math.min(lat.t.length - 1, lowerIndex(lat.t, win[1]));
    let mn = Infinity;
    let mx = -Infinity;
    if (colorBy) {
      for (let i = a; i <= b; i++) {
        const v = valueAt(colorBy, lat.t[i]!);
        if (v !== null) {
          mn = Math.min(mn, v);
          mx = Math.max(mx, v);
        }
      }
    }
    g.lineWidth = 3.5;
    g.lineCap = "round";
    for (let i = a; i <= b; i++) {
      if (!Number.isFinite(proj.xs[i]!) || !Number.isFinite(proj.xs[i - 1]!)) continue;
      const v = colorBy ? valueAt(colorBy, lat.t[i]!) : null;
      const f = v === null || mx === mn ? 0.5 : (v - mn) / (mx - mn);
      g.strokeStyle = `hsl(${(1 - f) * 220}, 85%, 55%)`;
      g.beginPath();
      g.moveTo(toPx.x(proj.xs[i - 1]!), toPx.y(proj.ys[i - 1]!));
      g.lineTo(toPx.x(proj.xs[i]!), toPx.y(proj.ys[i]!));
      g.stroke();
    }
    // beacon
    if (beacon) {
      const bx = toPx.x(beacon.lon * proj.k);
      const by = toPx.y(beacon.lat);
      g.fillStyle = "#f8fafc";
      g.strokeStyle = "#0f172a";
      g.lineWidth = 2;
      g.fillRect(bx - 6, by - 6, 12, 12);
      g.strokeRect(bx - 6, by - 6, 12, 12);
      g.fillStyle = "#0f172a";
      g.fillRect(bx - 6, by - 6, 6, 6);
      g.fillRect(bx, by, 6, 6);
    }
    // cursor
    if (cursorT !== null && lon) {
      const la = valueAt(lat, cursorT);
      const lo = valueAt(lon, cursorT);
      if (la !== null && lo !== null) {
        g.fillStyle = "#facc15";
        g.strokeStyle = "#0f172a";
        g.lineWidth = 2;
        g.beginPath();
        g.arc(toPx.x(lo * proj.k), toPx.y(la), 6, 0, Math.PI * 2);
        g.fill();
        g.stroke();
      }
    }
  }, [proj, toPx, size, win, cursorT, beacon, colorBy, lat, lon]);

  useEffect(() => {
    const c = canvas.current;
    if (!c) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = c.getBoundingClientRect();
      const f = Math.exp(-e.deltaY * 0.0015);
      setZoom((z) => {
        const k = Math.min(40, Math.max(0.5, z.k * f));
        const ratio = k / z.k;
        const px = e.clientX - r.left - size.w / 2;
        const py = e.clientY - r.top - size.h / 2;
        return { k, x: px - (px - z.x) * ratio, y: py - (py - z.y) * ratio };
      });
    };
    c.addEventListener("wheel", onWheel, { passive: false });
    return () => c.removeEventListener("wheel", onWheel);
  }, [size]);

  if (!proj) return <div className="flex h-[300px] items-center justify-center rounded-lg border text-sm text-muted-foreground">GPS —</div>;
  return (
    <div className="w-full">
      <canvas
        ref={canvas}
        style={{ width: size.w, height: size.h, touchAction: "none" }}
        className="block cursor-grab rounded-lg bg-muted/40"
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId);
          dragFrom.current = { x: e.clientX, y: e.clientY, zx: zoom.x, zy: zoom.y, moved: false };
        }}
        onPointerMove={(e) => {
          const d = dragFrom.current;
          if (!d) return;
          const dx = e.clientX - d.x;
          const dy = e.clientY - d.y;
          if (Math.abs(dx) + Math.abs(dy) > 4) d.moved = true;
          if (d.moved) setZoom((z) => ({ ...z, x: d.zx + dx, y: d.zy + dy }));
        }}
        onPointerUp={(e) => {
          const d = dragFrom.current;
          dragFrom.current = null;
          if (!d || d.moved || !toPx || !lat || !lon) return;
          // Click: snap the beacon to the nearest point of the track.
          const r = e.currentTarget.getBoundingClientRect();
          const p = toPx.inv(e.clientX - r.left, e.clientY - r.top);
          let best = { i: -1, d: Infinity };
          for (let i = 0; i < proj.xs.length; i++) {
            const dd = (proj.xs[i]! - p.x) ** 2 + (proj.ys[i]! - p.y) ** 2;
            if (dd < best.d) best = { i, d: dd };
          }
          if (best.i >= 0) {
            const la = lat.v[best.i]!;
            const lo = valueAt(lon, lat.t[best.i]!);
            if (lo !== null) onBeacon({ lat: la, lon: lo });
          }
        }}
        onDoubleClick={() => setZoom({ k: 1, x: 0, y: 0 })}
      />
    </div>
  );
}
