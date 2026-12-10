// EV chargers over OCPP 1.6J (DECISIONS.md D57/D60): one MeterValues "meterValue" element as the
// CSMS (services/input/ocpp) forwards it to ingest.{org}.{device}, provider "ocpp":
//
//	{"connectorId":1,"transactionId":42,"meterValue":{"timestamp":"...","sampledValue":[
//	  {"value":"1234.5","measurand":"Energy.Active.Import.Register","unit":"Wh","phase":"L1","context":"Sample.Periodic"}, ...]}}
//
// Measurands and units are OCPP's own (spec section 7.31/7.43, not vendor bytes), mapped onto the
// sensor types every energy meter already uses, in their units (kWh, W, A, V, Hz, %):
//
//	Energy.Active.Import.Register  -> energy_a_plus   Energy.Active.Export.Register -> energy_a_minus
//	Energy.Reactive.Import.Register -> energy_q_plus  Energy.Reactive.Export.Register -> energy_q_minus
//	Power.Active.Import  -> power_p_total, or power_p1..3 with a phase
//	Power.Reactive.Import -> power_q_total, or power_q1..3
//	Current.Import       -> current_i1..3 with a phase (N -> current_in), else current_i_avg
//	Voltage              -> voltage_u1..3 (L1, L1-N...), voltage_u12/23/31 (L1-L2...), else voltage_u1
//	Frequency -> frequency   Power.Factor -> power_factor   SoC (the vehicle's battery) -> battery_level
//
// A sample without a measurand is Energy.Active.Import.Register (the spec's default). The connector
// is the record's DeviceIndex, so a two-connector charger keeps its outlets apart.
package ocpp

import (
	"encoding/json"
	"strconv"
	"strings"
	"time"

	"github.com/zc8-io/zc8/packages/go-parse/record"
)

const dm = "ocpp"

type sampled struct {
	Value     string `json:"value"`
	Measurand string `json:"measurand"`
	Unit      string `json:"unit"`
	Phase     string `json:"phase"`
	Context   string `json:"context"`
	Format    string `json:"format"`
}

type message struct {
	ConnectorID int `json:"connectorId"`
	MeterValue  struct {
		Timestamp    string    `json:"timestamp"`
		SampledValue []sampled `json:"sampledValue"`
	} `json:"meterValue"`
}

// scale converts a value to the sensor type's unit: k-prefixed units to their base, Wh/varh to kWh/kvarh.
func scale(v float64, unit string, energy bool) float64 {
	u := strings.ToLower(unit)
	kilo := strings.HasPrefix(u, "k")
	switch {
	case energy && kilo:
		return v
	case energy:
		return v / 1000 // Wh, varh (the default unit) -> kWh, kvarh
	case kilo:
		return v * 1000 // kW, kvar, kVA -> W, var, VA
	}
	return v
}

func phaseIndex(phase string) (one string, pair string) {
	p := strings.ToUpper(strings.TrimSpace(phase))
	switch p {
	case "L1", "L1-N":
		return "1", ""
	case "L2", "L2-N":
		return "2", ""
	case "L3", "L3-N":
		return "3", ""
	case "N":
		return "N", ""
	case "L1-L2":
		return "", "12"
	case "L2-L3":
		return "", "23"
	case "L3-L1":
		return "", "31"
	}
	return "", ""
}

func sensorFor(s sampled) (string, bool) {
	st := record.ST
	m := s.Measurand
	if m == "" {
		m = "Energy.Active.Import.Register"
	}
	one, pair := phaseIndex(s.Phase)
	switch m {
	case "Energy.Active.Import.Register":
		return st.EnergyAPlus, true
	case "Energy.Active.Export.Register":
		return st.EnergyAMinus, true
	case "Energy.Reactive.Import.Register":
		return st.EnergyQPlus, true
	case "Energy.Reactive.Export.Register":
		return st.EnergyQMinus, true
	case "Power.Active.Import":
		return map[string]string{"": st.PowerPTotal, "1": st.PowerP1, "2": st.PowerP2, "3": st.PowerP3}[one], one != "N"
	case "Power.Reactive.Import":
		return map[string]string{"": st.PowerQTotal, "1": st.PowerQ1, "2": st.PowerQ2, "3": st.PowerQ3}[one], one != "N"
	case "Current.Import":
		if pair != "" {
			return "", false
		}
		return map[string]string{"": st.CurrentIAvg, "1": st.CurrentI1, "2": st.CurrentI2, "3": st.CurrentI3, "N": st.CurrentIN}[one], true
	case "Voltage":
		if pair != "" {
			return map[string]string{"12": st.VoltageU12, "23": st.VoltageU23, "31": st.VoltageU31}[pair], true
		}
		return map[string]string{"": st.VoltageU1, "1": st.VoltageU1, "2": st.VoltageU2, "3": st.VoltageU3}[one], one != "N"
	case "Frequency":
		return st.Frequency, true
	case "Power.Factor":
		return st.PowerFactor, true
	case "SoC":
		return st.BatteryLevel, true
	}
	return "", false
}

// DecodeMeterValue turns one forwarded meterValue into sensor records. ts is used when the element
// has no (parsable) timestamp. Signed meter data (format SignedData) is skipped.
func DecodeMeterValue(payload []byte, deviceID, provider string, ts time.Time) []record.SensorDataRecord {
	var msg message
	if err := json.Unmarshal(payload, &msg); err != nil {
		return nil
	}
	if t, err := time.Parse(time.RFC3339Nano, msg.MeterValue.Timestamp); err == nil {
		ts = t.UTC()
	}
	var out []record.SensorDataRecord
	for _, s := range msg.MeterValue.SampledValue {
		if s.Format == "SignedData" {
			continue
		}
		sensorType, ok := sensorFor(s)
		if !ok || sensorType == "" {
			continue
		}
		v, err := strconv.ParseFloat(strings.TrimSpace(s.Value), 64)
		if err != nil {
			continue
		}
		energy := strings.HasPrefix(s.Measurand, "Energy.") || s.Measurand == ""
		r := record.NewFloat(sensorType, dm, deviceID, provider, scale(v, s.Unit, energy), ts)
		r.DeviceIndex = msg.ConnectorID
		out = append(out, r)
	}
	return out
}
