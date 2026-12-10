package imt

import (
	"encoding/json"
	"log"
	"strings"
	"time"

	"github.com/zc8-io/zc8/packages/go-parse/record"
)

// WebLab rigs (DECISIONS.md D36): ESP32s publishing JSON frames to NATS ingest.{org}.{device} with
// provider "custom". One frame = one control-loop sample:
//
//	{"t": 1794883323151, "e": 7, "v": {"level": 81.2, "sp": 120, "pump": 64.5, "reservoir": 250, "raw": 3100}}
//
//	t  sample time, Unix ms (optional: the ingest timestamp otherwise)
//	e  the control-session epoch the rig is running (optional)
//	v  the rig kind's live values, keyed as in apps/api/src/weblab/kinds.ts
//
// Device models (registry device_model): weblab_tank, weblab_stepper, weblab_thermal. Unknown keys
// are ignored -- the key -> sensor_type tables below are the contract.
var weblabKeys = map[string]map[string]string{
	"weblab_tank": {
		"level": record.ST.WLLevel, "sp": record.ST.WLSetpoint, "pump": record.ST.WLEffort,
		"reservoir": record.ST.WLReservoir, "raw": record.ST.WLLevelRaw,
	},
	"weblab_stepper": {
		"angle": record.ST.WLAngle, "target": record.ST.WLSetpoint, "speed": record.ST.WLMotorSpeed,
		"current": record.ST.WLMotorCurrent,
	},
	"weblab_thermal": {
		"temp": record.ST.WLChamberTemp, "sp": record.ST.WLSetpoint, "heater": record.ST.WLEffort,
		"element": record.ST.WLHeaterTemp,
	},
}

type weblabFrame struct {
	T *int64             `json:"t"`
	E *int64             `json:"e"`
	V map[string]float64 `json:"v"`
}

// ParseWebLab decodes one WebLab frame. model/submodel as the registry has them: either the merged
// "weblab_tank" or "weblab" + "tank".
func ParseWebLab(model, submodel, message, deviceID string) []record.SensorDataRecord {
	dm := strings.ToLower(model)
	if submodel != "" {
		dm = strings.ToLower(model + "_" + submodel)
	}
	keys, ok := weblabKeys[dm]
	if !ok {
		return nil
	}
	var f weblabFrame
	if err := json.Unmarshal([]byte(message), &f); err != nil {
		log.Printf("[imt] ParseWebLab[%s]: %v", deviceID, err)
		return nil
	}
	ts := time.Now().UTC()
	if f.T != nil && *f.T > 0 {
		ts = time.UnixMilli(*f.T).UTC()
	}
	out := make([]record.SensorDataRecord, 0, len(f.V)+1)
	for k, v := range f.V {
		if st, ok := keys[k]; ok {
			out = append(out, record.NewFloat(st, dm, deviceID, "custom", v, ts))
		}
	}
	if f.E != nil {
		out = append(out, record.NewInt(record.ST.WLEpoch, dm, deviceID, "custom", *f.E, ts))
	}
	return out
}
