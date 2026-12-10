package ocpp

import (
	"testing"
	"time"
)

func TestDecodeMeterValue(t *testing.T) {
	msg := `{"connectorId":1,"transactionId":7,"meterValue":{"timestamp":"2026-11-27T10:00:00Z","sampledValue":[
		{"value":"12345","measurand":"Energy.Active.Import.Register","unit":"Wh"},
		{"value":"7.2","measurand":"Power.Active.Import","unit":"kW"},
		{"value":"10.5","measurand":"Current.Import","phase":"L1","unit":"A"},
		{"value":"229.8","measurand":"Voltage","phase":"L2-N","unit":"V"},
		{"value":"398","measurand":"Voltage","phase":"L1-L2","unit":"V"},
		{"value":"64","measurand":"SoC","unit":"Percent"},
		{"value":"3"},
		{"value":"x","measurand":"Temperature"}]}}`
	recs := DecodeMeterValue([]byte(msg), "dev", "ocpp", time.Now())
	got := map[string]float64{}
	for _, r := range recs {
		if r.DeviceIndex != 1 {
			t.Fatalf("connector not kept: %+v", r)
		}
		got[r.SensorType] += *r.ValueFloat
	}
	want := map[string]float64{"energy_a_plus": 12.345 + 0.003, "power_p_total": 7200, "current_i1": 10.5, "voltage_u2": 229.8, "voltage_u12": 398, "battery_level": 64}
	for k, v := range want {
		if d := got[k] - v; d > 1e-9 || d < -1e-9 {
			t.Errorf("%s = %v, want %v", k, got[k], v)
		}
	}
	if len(got) != len(want) {
		t.Errorf("unexpected types: %v", got)
	}
	if recs[0].Timestamp.Format(time.RFC3339) != "2026-11-27T10:00:00Z" {
		t.Errorf("timestamp not taken from the element: %v", recs[0].Timestamp)
	}
}
