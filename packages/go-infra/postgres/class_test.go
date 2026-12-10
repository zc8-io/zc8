package postgres

import "testing"

// D79: device > model's sensor type > model > iot.
func TestClassOf(t *testing.T) {
	m := DeviceProfile{ModelClass: "testbench", SensorClasses: map[string]string{"air_temp": "iot"}}
	for st, want := range map[string]string{"air_temp": "iot", "torque": "testbench"} {
		if got := m.ClassOf(st); got != want {
			t.Errorf("model rules: %s -> %s, want %s", st, got, want)
		}
	}
	d := m
	d.DeviceClass = "weblab"
	if got := d.ClassOf("air_temp"); got != "weblab" {
		t.Errorf("device override: got %s", got)
	}
	if got := (DeviceProfile{}).ClassOf("x"); got != DefaultDataClass {
		t.Errorf("default: got %s", got)
	}
}
