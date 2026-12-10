// DJI aircraft telemetry (DECISIONS.md D54): the OSD message DJI Pilot 2 publishes for the aircraft
// on thing/product/{aircraft_sn}/osd (DJI Cloud API, Pilot-to-Cloud, aircraft properties):
//
//	{"tid":"...","bid":"...","timestamp":1700000000000,"gateway":"<rc sn>","data":{
//	  "latitude":-23.6, "longitude":-46.5, "height":812.3, "elevation":40.1,
//	  "attitude_head":90, "attitude_pitch":-2.1, "attitude_roll":0.4,
//	  "horizontal_speed":5.2, "vertical_speed":0.1, "home_distance":120.5,
//	  "mode_code":3, "wind_speed":2.3,
//	  "battery":{"capacity_percent":76,"remain_flight_time":1500},
//	  "position_state":{"gps_number":18,"rtk_number":0,"is_fixed":0},
//	  "39-0-7":{"gimbal_pitch":-30.0,"gimbal_yaw":91.2,"zoom_factor":2}}}
//
// Field names are DJI's (aircraft properties reference); anything absent is simply not emitted, and
// a (0, 0) position (no satellite fix) is skipped rather than drawn off the coast of Africa.
package dji

import (
	"encoding/json"
	"regexp"
	"sort"
	"time"

	"github.com/zc8-io/zc8/packages/go-parse/record"
)

const dm = "dji"

var payloadKey = regexp.MustCompile(`^\d+-\d+-\d+$`)

type osdMessage struct {
	Timestamp int64                      `json:"timestamp"`
	Data      map[string]json.RawMessage `json:"data"`
}

func num(m map[string]json.RawMessage, k string) (float64, bool) {
	raw, ok := m[k]
	if !ok {
		return 0, false
	}
	var v float64
	if err := json.Unmarshal(raw, &v); err != nil {
		return 0, false
	}
	return v, true
}

func obj(m map[string]json.RawMessage, k string) map[string]json.RawMessage {
	var o map[string]json.RawMessage
	if raw, ok := m[k]; ok {
		_ = json.Unmarshal(raw, &o)
	}
	return o
}

// DecodeOSD turns one aircraft OSD message into sensor records. ts is used when the message has
// no timestamp of its own.
func DecodeOSD(payload []byte, deviceID, provider string, ts time.Time) []record.SensorDataRecord {
	var msg osdMessage
	if err := json.Unmarshal(payload, &msg); err != nil || msg.Data == nil {
		return nil
	}
	if msg.Timestamp > 0 {
		ts = time.UnixMilli(msg.Timestamp).UTC()
	}
	st := record.ST
	d := msg.Data
	var out []record.SensorDataRecord
	add := func(sensorType string, v float64) {
		out = append(out, record.NewFloat(sensorType, dm, deviceID, provider, v, ts))
	}
	lat, okLat := num(d, "latitude")
	lng, okLng := num(d, "longitude")
	if okLat && okLng && !(lat == 0 && lng == 0) {
		add(st.Latitude, lat)
		add(st.Longitude, lng)
	}
	for k, t := range map[string]string{
		"height": st.DroneHeight, "elevation": st.DroneElevation, "attitude_head": st.Heading, "attitude_pitch": st.Pitch,
		"attitude_roll": st.Roll, "horizontal_speed": st.HorizontalSpeed, "vertical_speed": st.VerticalSpeed,
		"home_distance": st.HomeDistance, "wind_speed": st.WindSpeed,
	} {
		if v, ok := num(d, k); ok {
			add(t, v)
		}
	}
	if v, ok := num(d, "mode_code"); ok {
		out = append(out, record.NewInt(st.FlightMode, dm, deviceID, provider, int64(v), ts))
	}
	if b := obj(d, "battery"); b != nil {
		if v, ok := num(b, "capacity_percent"); ok {
			add(st.BatteryLevel, v)
		}
		if v, ok := num(b, "remain_flight_time"); ok {
			add(st.RemainFlightTime, v)
		}
	}
	if p := obj(d, "position_state"); p != nil {
		if v, ok := num(p, "gps_number"); ok {
			out = append(out, record.NewInt(st.GPSSatellites, dm, deviceID, provider, int64(v), ts))
		}
	}
	// The main payload (first "type-subtype-index" key): its gimbal angles.
	var keys []string
	for k := range d {
		if payloadKey.MatchString(k) {
			keys = append(keys, k)
		}
	}
	sort.Strings(keys)
	if len(keys) > 0 {
		g := obj(d, keys[0])
		if v, ok := num(g, "gimbal_pitch"); ok {
			add(st.GimbalPitch, v)
		}
		if v, ok := num(g, "gimbal_yaw"); ok {
			add(st.GimbalYaw, v)
		}
	}
	// Map iteration order is random; keep records in a stable order.
	sort.SliceStable(out, func(i, j int) bool { return out[i].SensorType < out[j].SensorType })
	return out
}
