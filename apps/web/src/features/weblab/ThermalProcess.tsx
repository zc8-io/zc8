import type { Frame } from "@/lib/weblab";
import { fmtNumber, t } from "@/i18n";

// Thermal chamber rig (kind "thermal"): the chamber glows with its temperature, the heater coil
// lights up with the heater output, the fan spins when on; chamber air, setpoint and heater
// element temperature as text, plus a thermometer scale 20–80 °C with the setpoint marked.
const SP = "var(--chart-3)";

export function ThermalProcess({ frame, params }: { frame: Frame | null; params: Record<string, unknown> }) {
  const temp = frame?.v.temp ?? 25;
  const heater = frame?.v.heater ?? 0;
  const element = frame?.v.element ?? 25;
  const sp = typeof params.sp === "number" ? params.sp : 45;
  const showSp = params.mode !== "manual";
  const fan = params.fan === true;
  const glow = Math.max(0, Math.min(0.6, (temp - 25) / 60));
  const scale = (v: number) => 268 - ((Math.max(20, Math.min(80, v)) - 20) / 60) * 216;
  return (
    <svg viewBox="0 0 420 330" className="block h-auto w-full" role="img" aria-label={t("weblab.thermal.aria")}>
      <defs>
        <linearGradient id="wl-heat" x1="0" x2="0" y1="1" y2="0">
          <stop offset="0" stopColor="var(--chart-3)" />
          <stop offset="1" stopColor="var(--chart-5)" />
        </linearGradient>
        <style>{`
          @keyframes wl-fan { to { transform: rotate(360deg) } }
          @media (prefers-reduced-motion: reduce) { .wl-fan { animation: none !important } }
        `}</style>
      </defs>
      {/* chamber */}
      <rect x="40" y="40" width="230" height="240" rx="14" className="fill-muted/50 stroke-muted-foreground/40" strokeWidth={2} />
      <rect x="56" y="56" width="198" height="208" rx="8" fill="url(#wl-heat)" opacity={glow} style={{ transition: "opacity .5s" }} />
      {/* heater coil */}
      <path d="M70 250 h170" className="stroke-muted-foreground/50" strokeWidth={4} />
      <path
        d="M80 240 q10 -16 20 0 t20 0 t20 0 t20 0 t20 0 t20 0 t20 0 t20 0"
        fill="none"
        stroke={heater > 2 ? "var(--chart-5)" : "currentColor"}
        className={heater > 2 ? "" : "text-muted-foreground/60"}
        strokeWidth={3}
        opacity={heater > 2 ? 0.4 + heater / 170 : 1}
      />
      <text x="155" y="140" textAnchor="middle" fontSize="30" fontWeight={600} className="fill-foreground font-mono tabular-nums">
        {frame ? fmtNumber(temp, { minimumFractionDigits: 1, maximumFractionDigits: 1 }) : "–"}
      </text>
      <text x="155" y="162" textAnchor="middle" fontSize="10" className="fill-muted-foreground font-mono">
        {t("weblab.thermal.air")} · °C
      </text>
      <text x="155" y="226" textAnchor="middle" fontSize="10" className="fill-muted-foreground font-mono tabular-nums">
        {t("weblab.thermal.element")} {frame ? fmtNumber(element, { maximumFractionDigits: 0 }) : "–"} °C · {fmtNumber(heater, { maximumFractionDigits: 0 })} %
      </text>
      {/* fan */}
      <g transform="translate(318 80)">
        <circle r={24} className="fill-card stroke-muted-foreground/60" strokeWidth={2} />
        <g className="wl-fan" style={{ animation: fan ? "wl-fan .6s linear infinite" : "none", transformBox: "fill-box", transformOrigin: "center" }}>
          {[0, 120, 240].map((a) => (
            <ellipse key={a} rx={5} ry={13} cy={-9} transform={`rotate(${a})`} className={fan ? "fill-primary" : "fill-muted-foreground/60"} />
          ))}
        </g>
      </g>
      <text x="318" y="122" textAnchor="middle" fontSize="10" className="fill-muted-foreground font-mono">
        {fan ? t("weblab.thermal.fanOn") : t("weblab.thermal.fanOff")}
      </text>
      {/* thermometer scale */}
      <line x1="380" x2="380" y1="52" y2="268" className="stroke-muted-foreground/40" strokeWidth={6} strokeLinecap="round" />
      <line x1="380" x2="380" y1={scale(temp)} y2="268" stroke="var(--chart-5)" strokeWidth={6} strokeLinecap="round" style={{ transition: "y1 .5s" }} />
      {[20, 40, 60, 80].map((v) => (
        <text key={v} x="392" y={scale(v) + 3} fontSize="10" className="fill-muted-foreground font-mono">
          {v}
        </text>
      ))}
      {showSp && (
        <g>
          <line x1="366" x2="390" y1={scale(sp)} y2={scale(sp)} stroke={SP} strokeWidth={2} strokeDasharray="4 3" />
          <text x="362" y={scale(sp) + 3} textAnchor="end" fontSize="10" fill={SP} className="font-mono">
            SP
          </text>
        </g>
      )}
    </svg>
  );
}
