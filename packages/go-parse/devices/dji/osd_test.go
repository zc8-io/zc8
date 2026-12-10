package dji

import (
	"testing"
	"time"
)

func TestDecodeOSD(t *testing.T) {
	msg := `{"tid":"t","bid":"b","timestamp":1795500000000,"gateway":"RC1","data":{"latitude":-23.648,"longitude":-46.573,"height":812.3,"elevation":40.1,"attitude_head":90,"attitude_pitch":-2.1,"attitude_roll":0.4,"horizontal_speed":5.2,"vertical_speed":0.1,"home_distance":120.5,"mode_code":3,"wind_speed":2.3,"battery":{"capacity_percent":76,"remain_flight_time":1500},"position_state":{"gps_number":18},"39-0-7":{"gimbal_pitch":-30,"gimbal_yaw":91.2}}}`
	recs := DecodeOSD([]byte(msg), "dev1", "dji", time.Now())
	got := map[string]float64{}
	for _, r := range recs {
		if r.ValueFloat != nil {
			got[r.SensorType] = *r.ValueFloat
		} else if r.ValueInt != nil {
			got[r.SensorType] = float64(*r.ValueInt)
		}
	}
	want := map[string]float64{"latitude": -23.648, "longitude": -46.573, "drone_height": 812.3, "drone_elevation": 40.1, "heading": 90, "flight_mode": 3, "battery_level": 76, "remain_flight_time": 1500, "gps_satellites": 18, "gimbal_pitch": -30, "wind_speed": 2.3}
	for k, v := range want {
		if got[k] != v {
			t.Errorf("%s = %v, want %v", k, got[k], v)
		}
	}
	if recs[0].Timestamp.UnixMilli() != 1795500000000 {
		t.Errorf("timestamp from the message: %v", recs[0].Timestamp)
	}
	// No fix: no position.
	for _, r := range DecodeOSD([]byte(`{"data":{"latitude":0,"longitude":0,"mode_code":0}}`), "d", "dji", time.Now()) {
		if r.SensorType == "latitude" {
			t.Fatal("(0,0) position emitted")
		}
	}
	if DecodeOSD([]byte(`not json`), "d", "dji", time.Now()) != nil {
		t.Fatal("garbage decoded")
	}
}
