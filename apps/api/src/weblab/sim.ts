// Simulated rigs (driver "sim", DECISIONS.md D36): the plant and the controller the ESP32 will run,
// so a rig works end to end -- control sessions, commands, live view -- before its hardware exists.
// The controller logic here is the reference for the firmware: same modes, same parameters.
import type { RigKind } from "../db/weblab/schema";

export type Frame = { t: number; v: Record<string, number> };

export interface Plant {
  // Advance dt seconds with these parameters; returns the live values (KINDS[kind].values order).
  step(dt: number, p: Record<string, unknown>): Record<string, number>;
}

const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));
const num = (p: Record<string, unknown>, k: string, d = 0) => (typeof p[k] === "number" ? (p[k] as number) : d);

// Upper tank level h (mm, 0..300): dh/dt = 0.012·u − c·√h, u = pump PWM 0..255, c = 0.18 (valve
// open: 0.32). The reservoir holds what the upper tank doesn't. PID: parallel form on PWM counts,
// conditional integration as anti-windup, derivative on error; on/off with hysteresis; manual %.
class TankPlant implements Plant {
  h = 60;
  u = 0;
  I = 0;
  ePrev = 0;
  acc = 0;
  mode = "";

  step(dt: number, p: Record<string, unknown>) {
    const mode = String(p.mode ?? "manual");
    if (mode !== this.mode) {
      this.I = 0;
      this.mode = mode;
    }
    const T = num(p, "T", 0.5);
    const sp = num(p, "sp");
    this.acc += dt;
    const noise = () => (Math.random() - 0.5) * 1.2;
    if (this.acc >= T) {
      const dtc = this.acc;
      this.acc = 0;
      const e = sp - (this.h + noise());
      if (mode === "manual") this.u = (num(p, "manual") / 100) * 255;
      else if (mode === "onoff") {
        const hy = num(p, "hyst", 4);
        if (e > hy) this.u = 255;
        else if (e < -hy) this.u = 0;
      } else {
        const kp = num(p, "kp"), ti = num(p, "ti"), td = num(p, "td");
        const D = (td * (e - this.ePrev)) / dtc;
        const raw = kp * (e + this.I + D);
        if (ti > 0 && raw > 0 && raw < 255) this.I += (e * dtc) / ti;
        if (ti <= 0) this.I = 0;
        this.u = clamp(kp * (e + this.I + D), 0, 255);
      }
      this.ePrev = e;
    }
    const reservoir = clamp(330 - this.h * 0.95, 0, 300);
    const qin = 0.012 * this.u * (reservoir > 8 ? 1 : 0);
    const qout = (p.drain ? 0.32 : 0.18) * Math.sqrt(Math.max(0, this.h));
    this.h = clamp(this.h + (qin - qout) * dt, 0, 300);
    const level = this.h + noise();
    const a = num(p, "a", -0.0505), b = num(p, "b", 237.6);
    return { level, sp, pump: (this.u / 255) * 100, reservoir, raw: a ? (level - b) / a : 0 };
  }
}

// Stepper: rotor angle (°) under a trapezoidal velocity profile (max rpm, acceleration rpm/s).
// Position mode drives to `target` the short way round; speed mode spins at `rpm` in `dir`.
// Driver disabled: no torque, the rotor coasts to a stop. Phase current follows the load.
class StepperPlant implements Plant {
  pos = 0; // ° (unwrapped)
  vel = 0; // °/s

  step(dt: number, p: Record<string, unknown>) {
    const enabled = p.enable !== false;
    const vmax = num(p, "rpm", 30) * 6;
    const a = num(p, "acc", 60) * 6;
    let want = 0;
    if (enabled && p.mode === "speed") want = (p.dir === "ccw" ? -1 : 1) * vmax;
    else if (enabled) {
      const cur = ((this.pos % 360) + 360) % 360;
      let d = num(p, "target") - cur;
      if (d > 180) d -= 360;
      if (d < -180) d += 360;
      const stop = (this.vel * this.vel) / (2 * a);
      want = Math.abs(d) < 0.2 ? 0 : Math.sign(d) * (Math.abs(d) <= stop ? Math.sqrt(2 * a * Math.abs(d)) : vmax);
    }
    const accel = enabled ? a : a * 0.5; // coasting decelerates slower
    this.vel += clamp(want - this.vel, -accel * dt, accel * dt);
    this.pos += this.vel * dt;
    const angle = ((this.pos % 360) + 360) % 360;
    const accelerating = Math.abs(want - this.vel) > 1;
    const current = enabled ? 0.35 + (accelerating ? 0.9 : 0.25) * (num(p, "micro", 16) >= 8 ? 1 : 1.1) + (Math.random() - 0.5) * 0.04 : 0;
    return { angle, target: p.mode === "speed" ? NaN : num(p, "target"), speed: this.vel / 6, current };
  }
}

// Thermal chamber: heater element (first order, tau 25 s) heats the chamber air (tau 60 s); losses
// to 25 °C ambient, much larger with the fan on. PID on chamber temperature, % output.
class ThermalPlant implements Plant {
  temp = 26;
  element = 26;
  u = 0;
  I = 0;
  ePrev = 0;
  acc = 0;
  mode = "";

  step(dt: number, p: Record<string, unknown>) {
    const mode = String(p.mode ?? "manual");
    if (mode !== this.mode) {
      this.I = 0;
      this.mode = mode;
    }
    this.acc += dt;
    const T = num(p, "T", 1);
    if (this.acc >= T) {
      const dtc = this.acc;
      this.acc = 0;
      const e = num(p, "sp") - this.temp;
      if (mode === "manual") this.u = num(p, "manual");
      else {
        const kp = num(p, "kp"), ti = num(p, "ti"), td = num(p, "td");
        const D = (td * (e - this.ePrev)) / dtc;
        const raw = kp * (e + this.I + D);
        if (ti > 0 && raw > 0 && raw < 100) this.I += (e * dtc) / ti;
        if (ti <= 0) this.I = 0;
        this.u = clamp(kp * (e + this.I + D), 0, 100);
      }
      this.ePrev = e;
    }
    this.element += ((25 + this.u * 1.6) - this.element) * (dt / 25);
    const loss = (this.temp - 25) / (p.fan ? 70 : 400);
    this.temp += ((this.element - this.temp) / 90 - loss) * dt;
    return { temp: this.temp + (Math.random() - 0.5) * 0.06, sp: mode === "manual" ? NaN : num(p, "sp"), heater: this.u, element: this.element };
  }
}

export function makePlant(kind: RigKind): Plant {
  switch (kind) {
    case "tank":
      return new TankPlant();
    case "stepper":
      return new StepperPlant();
    case "thermal":
      return new ThermalPlant();
  }
}
