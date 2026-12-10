package imt

import (
	"testing"
)

func TestParseWebLab(t *testing.T) {
	recs := ParseWebLab("WEBLAB_TANK", "", `{"t":1794883323151,"e":7,"v":{"level":81.25,"sp":120,"pump":64.5,"bogus":1}}`, "dev1")
	got := map[string]float64{}
	for _, r := range recs {
		if r.ValueFloat != nil {
			got[r.SensorType] = *r.ValueFloat
		} else if r.ValueInt != nil {
			got[r.SensorType] = float64(*r.ValueInt)
		}
		if r.DeviceModel != "weblab_tank" || r.Timestamp.UnixMilli() != 1794883323151 || r.Provider != "custom" {
			t.Fatalf("record %+v", r)
		}
	}
	want := map[string]float64{"wl_level": 81.25, "wl_setpoint": 120, "wl_effort": 64.5, "wl_epoch": 7}
	if len(got) != len(want) {
		t.Fatalf("got %v", got)
	}
	for k, v := range want {
		if got[k] != v {
			t.Fatalf("%s = %v, want %v (all %v)", k, got[k], v, got)
		}
	}
	if ParseWebLab("weblab", "stepper", `{"v":{"angle":90,"speed":30}}`, "d")[0].SensorType == "" {
		t.Fatal("stepper")
	}
	if ParseWebLab("weblab_thermal", "", `not json`, "d") != nil {
		t.Fatal("bad json must give nil")
	}
	if ParseWebLab("other", "", `{"v":{"temp":1}}`, "d") != nil {
		t.Fatal("unknown model must give nil")
	}
}
