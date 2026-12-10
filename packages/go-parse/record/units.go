package record

import (
	"encoding/json"
	"reflect"
)

// Units: what each sensor_type's value IS, for people (D86). The unit belongs to the sensor type, never to a
// reading: decoders convert to it (e.g. kelvin -> °C, Wh -> kWh) and nothing about units is written to InfluxDB
// or sent on the wire -- it is documented once here and shown by the UI (apps/api syncs it into
// public.sensor_types: unit, kind, value_type; `go run ./cmd/vocabulary` writes the JSON the API reads).
//
// Symbols follow the SI (BIPM SI Brochure) where an SI unit or an SI-accepted unit exists: °C, %, V, A, W, var,
// V·A, kW·h, Hz, m, mm, m/s, m³, lx, W/m², hPa, µS/cm, µg/m³, s, h, min, °. ppm is kept for CO₂ (what every
// sensor and standard prints; 1 ppm = 1 µmol/mol). Kind says how to read a value without a unit.
//
// Every code in ST must have an entry (TestEveryTypeHasAUnitEntry). Verified = the unit was checked in the
// decoder's code or the vendor table it cites; false = the code doesn't settle it yet (shown, but flagged).

type UnitKind string

const (
	KindQuantity UnitKind = "quantity" // a physical quantity in Unit
	KindRatio    UnitKind = "ratio"    // dimensionless ratio (power factor, ...)
	KindCount    UnitKind = "count"    // a number of things (pulses, people, satellites)
	KindBool     UnitKind = "bool"     // true/false state
	KindEnum     UnitKind = "enum"     // a code with documented meanings (see the ST comment)
	KindRaw      UnitKind = "raw"      // an uncalibrated reading (counts, ADC levels)
	KindIndex    UnitKind = "index"    // a scale defined by a standard (UV index, IAQ index)
	KindID       UnitKind = "id"       // an identifier
)

type UnitInfo struct {
	Unit      string   `json:"unit,omitempty"` // SI symbol; empty for counts, states, codes and ratios
	Kind      UnitKind `json:"kind"`
	ValueType string   `json:"value_type,omitempty"` // float | int | bool, when every decoder agrees
	Verified  bool     `json:"verified"`
	Note      string   `json:"note,omitempty"`
	// Personal (D89): readings that describe people -- presence, occupancy, counting, bed radar, location. The
	// lake keeps them raw for at most 1 year (retention class "personal"), then only summaries with no link to a
	// person. Set from personalTypes below, never per entry.
	Personal bool `json:"personal,omitempty"`
}

func q(unit string) UnitInfo {
	return UnitInfo{Unit: unit, Kind: KindQuantity, ValueType: "float", Verified: true}
}
func k(kind UnitKind, vt string) UnitInfo { return UnitInfo{Kind: kind, ValueType: vt, Verified: true} }

var (
	boolean = k(KindBool, "bool")
	enum    = k(KindEnum, "int")
	count   = k(KindCount, "int")
	ratio   = UnitInfo{Kind: KindRatio, ValueType: "float", Verified: true}
	seconds = q("s")
	degree  = q("°")
)

// Units by sensor_type code.
var Units = map[string]UnitInfo{
	// soil / irrigation (IMT LNV3)
	"soil_moisture_raw":     k(KindRaw, "int"),
	"board_voltage":         q("V"), // imt.Parse: x / 1000
	"solenoid_valve_raw":    k(KindRaw, ""),
	"solenoid_valve_status": boolean,

	// weather / environment (NIT21LI-EMW104, KS3000, EM300, AM19)
	"internal_temp":            q("°C"), // NIT21LI: K/100 - 273.15
	"internal_rh":              q("%"),
	"air_temp":                 q("°C"), // NIT21LI K/10 - 273.15; EM300 x/10; AM19 DHT11 x/10
	"air_rh":                   q("%"),
	"wind_speed":               q("m/s"),
	"wind_gust":                q("m/s"),
	"wind_dir":                 degree,
	"rain_depth":               q("mm"),
	"solar_rad":                q("W/m²"),
	"illuminance":              q("lx"),
	"uv_index":                 k(KindIndex, "float"),
	"air_press":                q("hPa"),
	"external_power":           boolean,
	"env_sensor_fail_status":   boolean,
	"internal_battery_voltage": q("V"),
	"battery_level":            q("%"),
	"battery_voltage":          q("V"),
	"c1_state":                 boolean,
	"c1_count":                 count,
	"c2_state":                 boolean,
	"c2_count":                 count,

	// energy meters (KS3000): totals and per phase
	"voltage_u_ll_avg": q("V"),
	"current_i_avg":    q("A"),
	"frequency":        q("Hz"),
	"power_p_total":    q("W"),
	"power_q_total":    q("var"),
	"power_factor":     ratio,
	"energy_a_plus":    q("kW·h"),
	"energy_q_plus":    q("kvar·h"),
	"energy_a_minus":   q("kW·h"),
	"energy_q_minus":   q("kvar·h"),
	"error_code":       k(KindEnum, "int"),
	"voltage_u1":       q("V"),
	"voltage_u2":       q("V"),
	"voltage_u3":       q("V"),
	"voltage_u12":      q("V"),
	"voltage_u23":      q("V"),
	"voltage_u31":      q("V"),
	"current_in":       q("A"),
	"current_i1":       q("A"),
	"current_i2":       q("A"),
	"current_i3":       q("A"),
	"power_p1":         q("W"),
	"power_p2":         q("W"),
	"power_p3":         q("W"),
	"power_q1":         q("var"),
	"power_q2":         q("var"),
	"power_q3":         q("var"),
	"power_s_total":    q("V·A"),
	"power_s1":         q("V·A"),
	"power_s2":         q("V·A"),
	"power_s3":         q("V·A"),
	"power_factor1":    ratio,
	"power_factor2":    ratio,
	"power_factor3":    ratio,
	"energy_s_total":   q("kV·A·h"),
	"horimetre":        q("h"),

	// pulses / water meters (EM300-DI, UC511, IMT SVC)
	"pulse_state": boolean,
	"pulse_count": count,
	"water_flow":  q("m³"),
	"water_conv":  q("m³"), // m³ per pulse
	"pulse_conv":  ratio,   // pulses per conversion unit
	"water_level": {Unit: "m", Kind: KindQuantity, ValueType: "float", Verified: false,
		Note: "EM500-SWL: m (x/100). DTL200: depends on the probe mode and range (khomp/dtl200.go); check it against Khomp's manual"},

	// soil (EM500-SMTC)
	"electrical_conductivity": q("µS/cm"),
	"soil_temp":               q("°C"),
	"soil_moisture":           q("%"),
	"temperature_mutation":    q("°C"), // a temperature difference
	"soil_temp_alarm":         enum,

	// buttons / IO (WS101, UC300, ...)
	"press_type":       enum,
	"press_state":      boolean,
	"press_count":      count,
	"current_loop":     q("mA"),
	"voltage_input":    q("V"),
	"digital_input":    boolean,
	"interrupt_level":  boolean,
	"interrupt_status": boolean,

	// bed / fall radar (VS373)
	"detection_status":        enum,
	"target_status":           enum,
	"use_time_now":            seconds,
	"use_time_today":          seconds,
	"region1_occupancy":       boolean,
	"region2_occupancy":       boolean,
	"region3_occupancy":       boolean,
	"region4_occupancy":       boolean,
	"region5_occupancy":       boolean,
	"region6_occupancy":       boolean,
	"region1_out_of_bed_time": seconds,
	"region2_out_of_bed_time": seconds,
	"region3_out_of_bed_time": seconds,
	"region4_out_of_bed_time": seconds,
	"region5_out_of_bed_time": seconds,
	"region6_out_of_bed_time": seconds,
	"respiratory_status":      enum,
	"respiratory_rate":        q("min⁻¹"), // breaths per minute
	"alarm_id":                k(KindID, "int"),
	"alarm_type":              enum,
	"alarm_status":            enum,
	"alarm_region_id":         k(KindID, "int"),

	// trackers (AT101)
	"air_temp_alarm":  enum,
	"latitude":        degree,
	"longitude":       degree,
	"motion_status":   enum,
	"geofence_status": enum,
	"device_position": enum,
	"tamper_status":   enum,

	// drones (DJI)
	"drone_height":       q("m"),
	"drone_elevation":    q("m"),
	"heading":            degree,
	"pitch":              degree,
	"roll":               degree,
	"horizontal_speed":   q("m/s"),
	"vertical_speed":     q("m/s"),
	"home_distance":      q("m"),
	"flight_mode":        enum,
	"gps_satellites":     count,
	"remain_flight_time": seconds,
	"gimbal_pitch":       degree,
	"gimbal_yaw":         degree,

	// irrigation controller (UC511/UC512)
	"water_pressure": {Kind: KindRaw, ValueType: "int", Verified: false,
		Note: "UC511 channel 0x09 type 0x7B: raw value, no scale in milesight/uc511.go; set the unit from Milesight's manual"},
	"pressure_sensor_fail_status": boolean,

	// presence / air quality / people counting (VS370, AM103, AM308, VS121, VS135)
	"occupancy_status":            boolean,
	"illuminance_status":          enum,
	"co2":                         q("ppm"),
	"pm2_5":                       q("µg/m³"),
	"pm10":                        q("µg/m³"),
	"pir_status":                  boolean,
	"motion_count":                count,
	"illuminance_raw":             k(KindRaw, "int"), // AM308 level 0-255, no lux conversion published
	"tvoc_index":                  k(KindIndex, "float"),
	"tvoc":                        q("µg/m³"),
	"people_line_in":              count,
	"people_line_out":             count,
	"people_line_total_in":        count,
	"people_line_total_out":       count,
	"people_line_in_child":        count,
	"people_line_out_child":       count,
	"people_line_total_in_child":  count,
	"people_line_total_out_child": count,
	"people_count":                count,
	"people_count_max":            count,

	// video devices (D71)
	"reachable":    boolean,
	"video_motion": boolean,
	"video_blind":  boolean,

	// WebLab rigs (D36)
	"wl_level":         q("mm"),
	"wl_reservoir":     q("mm"),
	"wl_level_raw":     k(KindRaw, "float"),
	"wl_angle":         degree,
	"wl_motor_speed":   q("r/min"),
	"wl_motor_current": q("A"),
	"wl_chamber_temp":  q("°C"),
	"wl_heater_temp":   q("°C"),
	"wl_setpoint":      {Kind: KindQuantity, ValueType: "float", Verified: true, Note: "in the rig's own unit (wl_level mm, wl_angle °, wl_chamber_temp °C)"},
	"wl_effort":        q("%"),
	"wl_epoch":         k(KindID, "int"),
}

// personalTypes: the sensor types whose readings describe people (D89 retention class "personal").
var personalTypes = []string{
	// bed / fall radar (VS373)
	"detection_status", "target_status", "use_time_now", "use_time_today",
	"region1_occupancy", "region2_occupancy", "region3_occupancy", "region4_occupancy", "region5_occupancy", "region6_occupancy",
	"region1_out_of_bed_time", "region2_out_of_bed_time", "region3_out_of_bed_time", "region4_out_of_bed_time",
	"region5_out_of_bed_time", "region6_out_of_bed_time",
	"respiratory_status", "respiratory_rate", "alarm_id", "alarm_type", "alarm_status", "alarm_region_id",
	// location (trackers)
	"latitude", "longitude", "geofence_status",
	// presence and people counting
	"occupancy_status", "pir_status", "motion_count",
	"people_line_in", "people_line_out", "people_line_total_in", "people_line_total_out",
	"people_line_in_child", "people_line_out_child", "people_line_total_in_child", "people_line_total_out_child",
	"people_count", "people_count_max",
}

func init() {
	for _, c := range personalTypes {
		if u, ok := Units[c]; ok {
			u.Personal = true
			Units[c] = u
		}
	}
}

// IsPersonal: the sensor type's readings describe people (D89).
func IsPersonal(code string) bool { return Units[code].Personal }

// Codes: every sensor_type code in ST, in field order.
func Codes() []string {
	v := reflect.ValueOf(ST)
	out := make([]string, 0, v.NumField())
	for i := 0; i < v.NumField(); i++ {
		if s, ok := v.Field(i).Interface().(string); ok && s != "" {
			out = append(out, s)
		}
	}
	return out
}

// VocabularyJSON: Units as stable, indented JSON (keys sorted by encoding/json), what apps/api reads.
func VocabularyJSON() ([]byte, error) {
	b, err := json.MarshalIndent(Units, "", "  ")
	if err != nil {
		return nil, err
	}
	return append(b, '\n'), nil
}
