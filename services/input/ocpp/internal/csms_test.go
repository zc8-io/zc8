package internal

import "testing"

func TestChargePointID(t *testing.T) {
	for in, want := range map[string]string{"/ocpp/CP-1": "CP-1", "/ocpp16j/CP-1": "CP-1", "/ocpp16/ABB 1/": "ABB 1", "/ocpp/": "", "/ocpp/a/b": "", "/other/CP": ""} {
		if got := chargePointID(in); got != want {
			t.Errorf("%q -> %q, want %q", in, got, want)
		}
	}
}

func TestMaskTag(t *testing.T) {
	if got := maskTag("04A1B2C3D4"); got != "04******D4" {
		t.Errorf("got %q", got)
	}
	if maskTag("123") != "****" {
		t.Error("short tags must be fully masked")
	}
}

func TestTo16AndEnergy(t *testing.T) {
	type uom = struct {
		Unit       string `json:"unit"`
		Multiplier int    `json:"multiplier"`
	}
	mv := meterValue201{Timestamp: "2026-11-27T10:00:00Z", SampledValue: []sampled201{
		{Value: 12.5, Measurand: "Energy.Active.Import.Register", UnitOfMeasure: &uom{Unit: "Wh", Multiplier: 3}},
		{Value: 7.2, Measurand: "Power.Active.Import", UnitOfMeasure: &uom{Unit: "kW"}},
		{Value: 230, Measurand: "Voltage", Phase: "L1-N"},
	}}
	got := to16(mv)
	if got.SampledValue[0].Value != "12500" || got.SampledValue[0].Unit != "Wh" {
		t.Fatalf("multiplier not applied: %+v", got.SampledValue[0])
	}
	if got.SampledValue[1].Value != "7.2" || got.SampledValue[1].Unit != "kW" {
		t.Fatalf("power: %+v", got.SampledValue[1])
	}
	if e := energyWh([]meterValue{got}); e == nil || *e != 12500 {
		t.Fatalf("energy register: %v", e)
	}
}
