import type { Frame } from "@/lib/weblab";
import { fmtNumber, t } from "@/i18n";

// Stepper rig (kind "stepper"): a dial with the rotor (its angle) and the target (dashed, position
// mode only), the speed and phase current under it. Rotates with each frame (~4 per second), eased.
const SP = "var(--chart-3)";

export function StepperProcess({ frame, params }: { frame: Frame | null; params: Record<string, unknown> }) {
  const angle = frame?.v.angle ?? 0;
  const target = frame?.v.target ?? (typeof params.target === "number" ? params.target : 0);
  const speed = frame?.v.speed ?? 0;
  const current = frame?.v.current ?? 0;
  const enabled = params.enable !== false;
  const showTarget = params.mode !== "speed";
  const C = { x: 210, y: 140 };
  const R = 112;
  const ticks = Array.from({ length: 72 }, (_, i) => i * 5);
  return (
    <svg viewBox="0 0 420 330" className="block h-auto w-full" role="img" aria-label={t("weblab.stepper.aria")}>
      <circle cx={C.x} cy={C.y} r={R} className="fill-muted/50 stroke-muted-foreground/40" strokeWidth={2} />
      {ticks.map((d) => {
        const a = (d * Math.PI) / 180;
        const long = d % 90 === 0, mid = d % 30 === 0;
        const l = long ? 14 : mid ? 9 : 4;
        return (
          <line
            key={d}
            x1={C.x + Math.sin(a) * R}
            y1={C.y - Math.cos(a) * R}
            x2={C.x + Math.sin(a) * (R - l)}
            y2={C.y - Math.cos(a) * (R - l)}
            className="stroke-muted-foreground/60"
            strokeWidth={long ? 2 : 1}
          />
        );
      })}
      {[0, 90, 180, 270].map((d) => {
        const a = (d * Math.PI) / 180;
        return (
          <text key={d} x={C.x + Math.sin(a) * (R + 16)} y={C.y - Math.cos(a) * (R + 16) + 4} textAnchor="middle" fontSize="10" className="fill-muted-foreground font-mono">
            {d}°
          </text>
        );
      })}
      {showTarget && (
        <g style={{ transform: `rotate(${target}deg)`, transformOrigin: `${C.x}px ${C.y}px`, transition: "transform .3s" }}>
          <line x1={C.x} y1={C.y} x2={C.x} y2={C.y - R + 6} stroke={SP} strokeWidth={2} strokeDasharray="5 4" />
          <circle cx={C.x} cy={C.y - R + 6} r={5} fill={SP} />
        </g>
      )}
      <g style={{ transform: `rotate(${angle}deg)`, transformOrigin: `${C.x}px ${C.y}px`, transition: "transform .25s linear" }}>
        <line x1={C.x} y1={C.y + 18} x2={C.x} y2={C.y - R + 20} className={enabled ? "stroke-primary" : "stroke-muted-foreground"} strokeWidth={7} strokeLinecap="round" />
      </g>
      <circle cx={C.x} cy={C.y} r={17} className={enabled ? "fill-primary" : "fill-muted-foreground"} />
      <circle cx={C.x} cy={C.y} r={5} className="fill-card" />
      <text x={C.x} y={302} textAnchor="middle" fontSize="18" fontWeight={600} className="fill-foreground font-mono tabular-nums">
        {frame ? `${fmtNumber(angle, { minimumFractionDigits: 1, maximumFractionDigits: 1 })}°` : "–"}
      </text>
      <text x={C.x} y={322} textAnchor="middle" fontSize="11" className="fill-muted-foreground font-mono tabular-nums">
        {frame ? `${fmtNumber(speed, { maximumFractionDigits: 1 })} rpm · ${fmtNumber(current, { maximumFractionDigits: 2 })} A` : ""}
        {!enabled ? ` · ${t("weblab.stepper.disabled")}` : ""}
      </text>
    </svg>
  );
}
