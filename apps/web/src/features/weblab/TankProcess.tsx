import type { Frame } from "@/lib/weblab";
import { fmtNumber, t } from "@/i18n";

// Two-tank level rig (kind "tank"): upper tank with the level and setpoint, drain valve, reservoir,
// pump lifting water back up. Driven by the latest frame (~4 re-renders/s); motion is CSS.
const WATER = "oklch(0.68 0.11 230)";
const WATER_DEEP = "oklch(0.55 0.12 240)";
const SP = "var(--chart-3)";

export function TankProcess({ frame, params }: { frame: Frame | null; params: Record<string, unknown> }) {
  const level = frame?.v.level ?? 0;
  const reservoir = frame?.v.reservoir ?? 0;
  const pump = frame?.v.pump ?? 0;
  const sp = Number(params.sp ?? 0);
  const showSp = params.mode !== "manual";
  const drain = params.drain === true;
  const y1 = 200 - Math.max(0, Math.min(300, level)) * 0.6;
  const y2 = 314 - (Math.max(0, Math.min(300, reservoir)) / 300) * 62;
  const ys = 200 - sp * 0.6;
  const running = pump > 3;
  const spin = running ? `${Math.max(0.25, 2.2 - pump / 50)}s` : "0s";
  return (
    <svg viewBox="0 0 420 330" className="block h-auto w-full" role="img" aria-label={t("weblab.tank.aria")}>
      <defs>
        <linearGradient id="wl-water" x1="0" x2="0" y1="0" y2="1">
          <stop offset="0" stopColor={WATER} />
          <stop offset="1" stopColor={WATER_DEEP} />
        </linearGradient>
        <clipPath id="wl-c1">
          <rect x="64" y="20" width="120" height="180" rx="6" />
        </clipPath>
        <clipPath id="wl-c2">
          <rect x="40" y="252" width="330" height="62" rx="6" />
        </clipPath>
        <style>{`
          @keyframes wl-flow { to { stroke-dashoffset: -30 } }
          @keyframes wl-spin { to { transform: rotate(360deg) } }
          .wl-flow { animation: wl-flow 0.9s linear infinite }
          @media (prefers-reduced-motion: reduce) { .wl-flow, .wl-imp { animation: none !important } }
        `}</style>
      </defs>
      <g className="fill-none stroke-muted-foreground/35" strokeWidth={7} strokeLinejoin="round">
        <path d="M330 252 V36 H184" />
        <path d="M124 200 V252" />
      </g>
      <path d="M330 252 V36 H184" fill="none" stroke={WATER} strokeWidth={3} strokeDasharray="6 9" strokeLinecap="round" className="wl-flow" style={{ opacity: running ? 1 : 0, animationDuration: `${Math.max(0.3, 1.6 - pump / 80)}s` }} />
      <path d="M124 200 V252" fill="none" stroke={WATER} strokeWidth={3} strokeDasharray="6 9" strokeLinecap="round" className="wl-flow" style={{ opacity: level > 2 ? 1 : 0 }} />

      {/* upper tank */}
      <rect x="64" y="20" width="120" height="180" rx="6" className="fill-muted/50 stroke-muted-foreground/40" strokeWidth={2} />
      <g clipPath="url(#wl-c1)">
        <rect x="64" y={y1} width="120" height={200 - y1} fill="url(#wl-water)" style={{ transition: "y .25s linear, height .25s linear" }} />
      </g>
      {showSp && (
        <g style={{ transform: `translateY(${ys}px)`, transition: "transform .3s" }}>
          <line x1="58" x2="190" y1="0" y2="0" stroke={SP} strokeWidth={2} strokeDasharray="5 4" />
          <text x="194" y="3" fontSize="10" fill={SP} className="font-mono">
            SP
          </text>
        </g>
      )}
      {[0, 50, 100, 150, 200, 250, 300].map((v) => (
        <g key={v}>
          <line x1="56" x2="64" y1={200 - v * 0.6} y2={200 - v * 0.6} className="stroke-muted-foreground/50" />
          <text x="50" y={203 - v * 0.6} textAnchor="end" fontSize="10" className="fill-muted-foreground font-mono">
            {v}
          </text>
        </g>
      ))}
      <text x="124" y="14" textAnchor="middle" fontSize="11" fontWeight={600} className="fill-foreground">
        {t("weblab.tank.upper")}
      </text>
      <text x="124" y="110" textAnchor="middle" fontSize="20" fontWeight={600} className="fill-foreground font-mono tabular-nums">
        {frame ? fmtNumber(level, { minimumFractionDigits: 1, maximumFractionDigits: 1 }) : "–"}
      </text>
      <text x="124" y="126" textAnchor="middle" fontSize="10" className="fill-muted-foreground font-mono">
        mm
      </text>
      {/* level sensor */}
      <rect x="110" y="20" width="28" height="9" rx="2" className="fill-primary" />
      <text x="142" y="28" fontSize="10" className="fill-primary font-mono">
        US
      </text>

      {/* drain valve */}
      <g transform="translate(124 226)">
        <path d="M-10 -8 L10 8 L10 -8 L-10 8 Z" className="fill-card stroke-muted-foreground/60" strokeWidth={2} />
        <circle r="3" className={drain ? "fill-destructive" : "fill-muted-foreground/60"} />
      </g>
      <text x="140" y="230" fontSize="10" className={drain ? "fill-destructive font-mono" : "fill-muted-foreground font-mono"}>
        {drain ? t("weblab.tank.valveOpen") : t("weblab.tank.valve")}
      </text>

      {/* reservoir */}
      <rect x="40" y="252" width="330" height="62" rx="6" className="fill-muted/50 stroke-muted-foreground/40" strokeWidth={2} />
      <g clipPath="url(#wl-c2)">
        <rect x="40" y={y2} width="330" height={314 - y2} fill="url(#wl-water)" opacity={0.85} style={{ transition: "y .25s linear, height .25s linear" }} />
      </g>
      <text x="52" y="270" fontSize="11" fontWeight={600} className="fill-foreground">
        {t("weblab.tank.reservoir")}
      </text>
      <text x="52" y="300" fontSize="10" className="fill-foreground font-mono tabular-nums">
        {frame ? `${fmtNumber(reservoir, { maximumFractionDigits: 0 })} mm` : "–"}
      </text>

      {/* pump */}
      <g transform="translate(330 196)">
        <circle r="20" className="fill-card stroke-muted-foreground/60" strokeWidth={2} />
        <g className="wl-imp" style={{ animation: running ? `wl-spin ${spin} linear infinite` : "none", transformBox: "fill-box", transformOrigin: "center" }}>
          {[0, 72, 144, 216, 288].map((a) => (
            <path key={a} d="M0 0 L0 -13" transform={`rotate(${a})`} className="stroke-primary" strokeWidth={3} strokeLinecap="round" />
          ))}
        </g>
        <circle r="3" className="fill-primary" />
      </g>
      <text x="356" y="190" fontSize="10" className="fill-foreground font-mono">
        {t("weblab.tank.pump")}
      </text>
      <text x="356" y="204" fontSize="10" className="fill-muted-foreground font-mono tabular-nums">
        {frame ? `${fmtNumber(pump, { maximumFractionDigits: 0 })} %` : "–"}
      </text>
    </svg>
  );
}
