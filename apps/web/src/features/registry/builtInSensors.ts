// Ported verbatim from apps/api/src/public/registry.html's BUILT_IN_SENSORS catalog. Devices
// whose decoder (packages/go-parse) emits a fixed, hardware-determined set of sensor_types --
// verified against each decoder file, not guessed. Deliberately excludes UC100/UC300/UC501
// (and any other Modbus-routed device): those carry ModbusChannel/IOChannel instead of a fixed
// SensorType, so their sensors are genuinely site-wiring-dependent and must stay manual, same
// as a fully custom device.
//
// `i` = device_index (lnv3_sm3dl's 3 depth probes and lnv3_svc's 3 valves are hardware-fixed
// counts, in the product itself -- not site config, safe to auto-create outright).
// `exclusive` marks mutually-exclusive wire-format variants (AM308's two TVOC formats,
// firmware-configured, never both on one device) -- both default unchecked so creating a
// device never silently picks the wrong one; the operator ticks whichever one this specific
// unit's firmware actually reports.
// `defaultChecked: false` marks optional lines on a multi-line device (VS135) where only line
// 1 is guaranteed to exist -- lines 2-4 are shown but unchecked until confirmed wired.
export type BuiltInSensor = { t: string; i?: number; exclusive?: boolean; defaultChecked?: boolean };

const KS3000_TYPES: BuiltInSensor[] = [
  "voltage_u_ll_avg", "current_i_avg", "frequency", "power_p_total", "power_q_total", "power_factor",
  "energy_a_plus", "energy_q_plus", "energy_a_minus", "energy_q_minus", "error_code",
  "voltage_u1", "voltage_u2", "voltage_u3", "voltage_u12", "voltage_u23", "voltage_u31",
  "current_in", "current_i1", "current_i2", "current_i3",
  "power_p1", "power_p2", "power_p3", "power_q1", "power_q2", "power_q3",
  "power_s_total", "power_s1", "power_s2", "power_s3",
  "power_factor1", "power_factor2", "power_factor3", "energy_s_total", "horimetre",
].map((t) => ({ t }));

function vs373RegionTypes(): BuiltInSensor[] {
  const out: BuiltInSensor[] = [];
  for (let i = 1; i <= 6; i++) out.push({ t: `region${i}_occupancy` });
  for (let i = 1; i <= 6; i++) out.push({ t: `region${i}_out_of_bed_time` });
  return out;
}

function vs135LineTypes(): BuiltInSensor[] {
  const out: BuiltInSensor[] = [];
  for (let line = 1; line <= 4; line++) {
    for (const t of ["people_line_in", "people_line_out", "people_line_total_in", "people_line_total_out"]) {
      out.push({ t, i: line, defaultChecked: line === 1 });
    }
  }
  return out;
}

export const BUILT_IN_SENSORS: Record<string, BuiltInSensor[]> = {
  dtl200: ["battery_level", "current_loop", "voltage_input", "water_level"].map((t) => ({ t })),
  nit21li_emw104: [
    "internal_temp", "internal_rh", "air_temp", "air_rh", "wind_speed", "wind_gust", "wind_dir",
    "rain_depth", "solar_rad", "illuminance", "uv_index", "air_press", "external_power",
    "env_sensor_fail_status", "internal_battery_voltage", "c1_state", "c1_count", "c2_state", "c2_count",
  ].map((t) => ({ t })),
  ks3000_lora: KS3000_TYPES,
  ks3000_wifi: KS3000_TYPES,
  em300_di: ["air_temp", "air_rh", "battery_level", "pulse_state", "pulse_count"].map((t) => ({ t })),
  em500_swl: ["battery_level", "water_level"].map((t) => ({ t })),
  em500_smtc: ["battery_level", "electrical_conductivity", "soil_moisture", "soil_temp", "soil_temp_alarm", "temperature_mutation"].map((t) => ({ t })),
  ws101: ["battery_level", "press_type"].map((t) => ({ t })),
  ws101_sos: ["battery_level", "press_type"].map((t) => ({ t })),
  ws101_scene: ["battery_level", "press_type"].map((t) => ({ t })),
  vs370: ["battery_level", "illuminance_status", "occupancy_status"].map((t) => ({ t })),
  vs373: [
    { t: "detection_status" }, { t: "target_status" }, { t: "use_time_now" }, { t: "use_time_today" },
    ...vs373RegionTypes(),
    { t: "respiratory_status" }, { t: "respiratory_rate" },
    { t: "alarm_id" }, { t: "alarm_type" }, { t: "alarm_status" }, { t: "alarm_region_id" },
  ],
  at101: ["air_temp", "air_temp_alarm", "battery_level", "device_position", "geofence_status", "latitude", "longitude", "motion_status", "tamper_status"].map((t) => ({ t })),
  uc511: ["battery_level", "solenoid_valve_status", "pulse_count", "digital_input", "water_pressure", "pressure_sensor_fail_status"].map((t) => ({ t })),
  lnv3_sm3dl: [{ t: "board_voltage" }, { t: "soil_moisture_raw", i: 1 }, { t: "soil_moisture_raw", i: 2 }, { t: "soil_moisture_raw", i: 3 }],
  lnv3_svc: [{ t: "board_voltage" }, { t: "pulse_count" }, { t: "solenoid_valve_raw", i: 1 }, { t: "solenoid_valve_raw", i: 2 }, { t: "solenoid_valve_raw", i: 3 }],
  am103: ["battery_level", "air_temp", "air_rh", "co2"].map((t) => ({ t })),
  am308: [
    { t: "battery_level" }, { t: "air_temp" }, { t: "air_rh" }, { t: "pir_status" }, { t: "illuminance_raw" },
    { t: "co2" }, { t: "air_press" }, { t: "pm2_5" }, { t: "pm10" },
    { t: "tvoc_index", exclusive: true }, { t: "tvoc", exclusive: true },
  ],
  vs121: ["people_count", "people_count_max", "people_line_in", "people_line_out", "people_line_total_in", "people_line_total_out"].map((t) => ({ t })),
  vs135: vs135LineTypes(),
};

export function builtInSensorsFor(model: string): BuiltInSensor[] | null {
  return BUILT_IN_SENSORS[(model || "").trim().toLowerCase()] ?? null;
}
