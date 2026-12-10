// What each kind of WebLab rig is (DECISIONS.md D36): its parameters with their limits (the server
// validates every command against these -- the browser never sends anything else), the defaults a
// new rig starts with, the safe state applied when a control session ends, and the live values it
// reports. The web draws each kind with its own component (apps/web/src/features/weblab).
import type { RigKind } from "../db/weblab/schema";

export type ParamSpec =
  | { type: "number"; min: number; max: number }
  | { type: "boolean" }
  | { type: "enum"; values: readonly string[] };

export type KindSpec = {
  params: Record<string, ParamSpec>;
  defaults: Record<string, unknown>;
  // Applied (by the platform, no user) whenever a session ends -- released, expired or revoked.
  safe: Record<string, unknown>;
  // Live values: frame key, unit, and the sensor_type the ESP32's frames carry it as (the decoder
  // packages/go-parse/devices/imt/weblab.go maps key -> sensor_type; the hub maps it back).
  values: readonly (readonly [string, string, string])[];
  // The registry device model an ESP32 rig of this kind is registered with.
  deviceModel: string;
};

export const KINDS: Record<RigKind, KindSpec> = {
  // Two-tank level loop: a pump lifts water from the reservoir to the upper tank, which drains back
  // through a valve. An ultrasonic sensor reads the upper level (level = a·raw + b).
  tank: {
    params: {
      mode: { type: "enum", values: ["manual", "onoff", "pid"] },
      sp: { type: "number", min: 0, max: 290 }, // setpoint, mm
      kp: { type: "number", min: 0, max: 100 }, // pump PWM counts per mm of error
      ti: { type: "number", min: 0, max: 600 }, // s; 0 = no integral action
      td: { type: "number", min: 0, max: 60 }, // s
      T: { type: "number", min: 0.1, max: 10 }, // control sample time, s
      hyst: { type: "number", min: 0, max: 50 }, // on/off hysteresis, mm
      manual: { type: "number", min: 0, max: 100 }, // manual pump output, %
      a: { type: "number", min: -10, max: 10 }, // sensor calibration slope
      b: { type: "number", min: -1000, max: 1000 }, // sensor calibration offset
      drain: { type: "boolean" }, // disturbance valve open
    },
    defaults: { mode: "pid", sp: 120, kp: 6, ti: 18, td: 0.6, T: 0.5, hyst: 4, manual: 0, a: -0.0505, b: 237.6, drain: false },
    safe: { mode: "manual", manual: 0, drain: false },
    values: [
      ["level", "mm", "wl_level"],
      ["sp", "mm", "wl_setpoint"],
      ["pump", "%", "wl_effort"],
      ["reservoir", "mm", "wl_reservoir"],
      ["raw", "", "wl_level_raw"],
    ],
    deviceModel: "weblab_tank",
  },
  // Stepper motor on a driver with microstepping: position mode (trapezoidal profile to a target
  // angle) or speed mode (constant rpm, either direction). Disabling the driver frees the rotor.
  stepper: {
    params: {
      mode: { type: "enum", values: ["position", "speed"] },
      enable: { type: "boolean" }, // driver enabled (holding torque)
      target: { type: "number", min: 0, max: 360 }, // °, position mode
      rpm: { type: "number", min: 1, max: 120 }, // max speed (position) / speed (speed mode)
      dir: { type: "enum", values: ["cw", "ccw"] }, // speed mode
      acc: { type: "number", min: 5, max: 600 }, // rpm/s
      micro: { type: "enum", values: ["1", "2", "4", "8", "16", "32"] }, // microsteps per step
    },
    defaults: { mode: "position", enable: true, target: 90, rpm: 30, dir: "cw", acc: 60, micro: "16" },
    safe: { enable: false },
    values: [
      ["angle", "°", "wl_angle"],
      ["target", "°", "wl_setpoint"],
      ["speed", "rpm", "wl_motor_speed"],
      ["current", "A", "wl_motor_current"],
    ],
    deviceModel: "weblab_stepper",
  },
  // Thermal chamber: a resistive heater (PWM) and a cooling fan, chamber air read by a PT100.
  // Manual heater output or PID on the chamber temperature.
  thermal: {
    params: {
      mode: { type: "enum", values: ["manual", "pid"] },
      sp: { type: "number", min: 25, max: 70 }, // °C
      kp: { type: "number", min: 0, max: 100 }, // % per °C
      ti: { type: "number", min: 0, max: 2000 }, // s; 0 = no integral action
      td: { type: "number", min: 0, max: 300 }, // s
      T: { type: "number", min: 0.5, max: 10 }, // s
      manual: { type: "number", min: 0, max: 100 }, // heater %, manual mode
      fan: { type: "boolean" },
    },
    defaults: { mode: "pid", sp: 45, kp: 9, ti: 120, td: 0, T: 1, manual: 0, fan: false },
    safe: { mode: "manual", manual: 0, fan: true }, // heater off, fan on: cool down
    values: [
      ["temp", "°C", "wl_chamber_temp"],
      ["sp", "°C", "wl_setpoint"],
      ["heater", "%", "wl_effort"],
      ["element", "°C", "wl_heater_temp"],
    ],
    deviceModel: "weblab_thermal",
  },
};

// A partial parameter change, checked against the kind. Returns the clean change or an error.
export function validateChange(kind: RigKind, change: Record<string, unknown>): { ok: Record<string, unknown> } | { error: string } {
  const spec = KINDS[kind].params;
  const out: Record<string, unknown> = {};
  const keys = Object.keys(change);
  if (!keys.length) return { error: "nothing to change" };
  for (const k of keys) {
    const p = spec[k];
    const v = change[k];
    if (!p) return { error: `unknown parameter "${k}"` };
    if (p.type === "number") {
      if (typeof v !== "number" || !Number.isFinite(v)) return { error: `${k} must be a number` };
      if (v < p.min || v > p.max) return { error: `${k} must be between ${p.min} and ${p.max}` };
    } else if (p.type === "boolean") {
      if (typeof v !== "boolean") return { error: `${k} must be true or false` };
    } else if (typeof v !== "string" || !p.values.includes(v)) return { error: `${k} must be one of ${p.values.join(", ")}` };
    out[k] = v;
  }
  return { ok: out };
}
