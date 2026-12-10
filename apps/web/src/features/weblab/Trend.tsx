import { useEffect, useRef, type RefObject } from "react";
import type { Frame } from "@/lib/weblab";
import { fmtTime } from "@/i18n";

// Process value vs setpoint (top), control effort as a filled strip (bottom). Canvas, redrawn 4×/s
// from the frames ref -- readings never go through React state.
// effortAbs: plot |effort| (a stepper's speed is signed by direction; the strip shows magnitude).
export type TrendSpec = { pv: string; sp: string | null; effort: string; yMax: number; effortMax: number; pvLabel: string; spLabel: string; effortLabel: string; pvUnit: string; effortUnit: string; effortAbs?: boolean };

const css = (el: Element, name: string) => getComputedStyle(el).getPropertyValue(name).trim();

export function Trend({ frames, spec, windowSec, showSp }: { frames: RefObject<Frame[]>; spec: TrendSpec; windowSec: number; showSp: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const cv = ref.current;
    if (!cv) return;
    const draw = () => {
      const ctx = cv.getContext("2d");
      if (!ctx) return;
      const dpr = window.devicePixelRatio || 1;
      const W = cv.clientWidth;
      const H = cv.clientHeight;
      if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) {
        cv.width = Math.round(W * dpr);
        cv.height = Math.round(H * dpr);
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, W, H);
      const colPv = css(cv, "--wl-pv");
      const colSp = css(cv, "--chart-3");
      const colEf = css(cv, "--chart-4");
      const grid = css(cv, "--border");
      const muted = css(cv, "--muted-foreground");
      const card = css(cv, "--card");
      const L = 40, R = 14, T = 10;
      const mainB = Math.round(H * 0.68);
      const effT = mainB + 24;
      const effB = H - 20;
      const now = Date.now();
      const t0 = now - windowSec * 1000;
      const X = (t: number) => L + ((t - t0) / (windowSec * 1000)) * (W - L - R);
      const Y = (v: number) => mainB - (Math.max(0, Math.min(spec.yMax, v)) / spec.yMax) * (mainB - T);
      const YE = (v: number) => effB - (Math.max(0, Math.min(spec.effortMax, v)) / spec.effortMax) * (effB - effT);
      ctx.font = "10px ui-monospace, SFMono-Regular, Menlo, monospace";
      ctx.lineWidth = 1;
      ctx.strokeStyle = grid;
      ctx.fillStyle = muted;
      for (let i = 0; i <= 4; i++) {
        const v = (spec.yMax / 4) * i;
        ctx.beginPath();
        ctx.moveTo(L, Y(v) + 0.5);
        ctx.lineTo(W - R, Y(v) + 0.5);
        ctx.stroke();
        ctx.textAlign = "right";
        ctx.fillText(String(Math.round(v)), L - 6, Y(v) + 3);
      }
      const tick = windowSec <= 60 ? 15 : windowSec <= 300 ? 60 : 180;
      ctx.textAlign = "center";
      for (let t = Math.ceil(t0 / 1000 / tick) * tick * 1000; t <= now; t += tick * 1000) {
        ctx.beginPath();
        ctx.moveTo(X(t) + 0.5, T);
        ctx.lineTo(X(t) + 0.5, effB);
        ctx.stroke();
        ctx.fillText(fmtTime(t, windowSec <= 60 ? { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" } : { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }), X(t), H - 5);
      }
      ctx.textAlign = "left";
      ctx.fillText(`${spec.effortLabel} (${spec.effortUnit})`, L + 4, effT - 7);
      ctx.textAlign = "right";
      ctx.fillText(String(spec.effortMax), L - 6, effT + 3);
      ctx.fillText("0", L - 6, effB + 3);

      const all = frames.current ?? [];
      let s = all.length;
      while (s > 0 && all[s - 1]!.t >= t0) s--;
      const pts = all.slice(Math.max(0, s - 1));
      if (pts.length < 2) return;
      // Thin out to ~2 points per pixel.
      const stepN = Math.max(1, Math.floor(pts.length / ((W - L - R) * 2)));
      const p = stepN > 1 ? pts.filter((_, i) => i % stepN === 0 || i === pts.length - 1) : pts;
      const val = (f: Frame, k: string) => (k === spec.effort && spec.effortAbs ? Math.abs(f.v[k] ?? 0) : (f.v[k] ?? 0));

      // effort strip
      ctx.beginPath();
      ctx.moveTo(X(p[0]!.t), effB);
      for (const f of p) ctx.lineTo(X(f.t), YE(val(f, spec.effort)));
      ctx.lineTo(X(p.at(-1)!.t), effB);
      ctx.closePath();
      ctx.globalAlpha = 0.22;
      ctx.fillStyle = colEf;
      ctx.fill();
      ctx.globalAlpha = 1;
      ctx.beginPath();
      p.forEach((f, i) => (i ? ctx.lineTo(X(f.t), YE(val(f, spec.effort))) : ctx.moveTo(X(f.t), YE(val(f, spec.effort)))));
      ctx.strokeStyle = colEf;
      ctx.lineWidth = 1.2;
      ctx.stroke();

      // setpoint, as steps
      if (spec.sp && showSp) {
        // A frame without a setpoint (manual / speed mode) breaks the line.
        ctx.beginPath();
        let prev: number | undefined;
        for (const f of p) {
          const sp = f.v[spec.sp];
          if (sp === undefined) {
            prev = undefined;
            continue;
          }
          if (prev === undefined) ctx.moveTo(X(f.t), Y(sp));
          else {
            ctx.lineTo(X(f.t), Y(prev));
            ctx.lineTo(X(f.t), Y(sp));
          }
          prev = sp;
        }
        ctx.setLineDash([6, 4]);
        ctx.strokeStyle = colSp;
        ctx.lineWidth = 1.6;
        ctx.stroke();
        ctx.setLineDash([]);
      }

      // process value + soft area
      ctx.beginPath();
      p.forEach((f, i) => (i ? ctx.lineTo(X(f.t), Y(val(f, spec.pv))) : ctx.moveTo(X(f.t), Y(val(f, spec.pv)))));
      ctx.strokeStyle = colPv;
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.lineTo(X(p.at(-1)!.t), mainB);
      ctx.lineTo(X(p[0]!.t), mainB);
      ctx.closePath();
      const g = ctx.createLinearGradient(0, T, 0, mainB);
      ctx.globalAlpha = 0.18;
      g.addColorStop(0, colPv);
      g.addColorStop(1, "transparent");
      ctx.fillStyle = g;
      ctx.fill();
      ctx.globalAlpha = 1;
      const last = p.at(-1)!;
      ctx.beginPath();
      ctx.arc(X(last.t), Y(val(last, spec.pv)), 4, 0, Math.PI * 2);
      ctx.fillStyle = colPv;
      ctx.fill();
      ctx.strokeStyle = card;
      ctx.lineWidth = 2;
      ctx.stroke();
    };
    draw();
    const id = setInterval(draw, 250);
    return () => clearInterval(id);
  }, [frames, spec, windowSec, showSp]);
  return <canvas ref={ref} className="block h-64 w-full [--wl-pv:oklch(0.62_0.12_235)]" aria-hidden />;
}
