package registry

import (
	"github.com/zc8-io/zc8/packages/go-parse/devices/dji"
	"github.com/zc8-io/zc8/packages/go-parse/devices/ocpp"
	"strings"
	"time"

	"github.com/zc8-io/zc8/packages/go-parse/devices/aspect"
	"github.com/zc8-io/zc8/packages/go-parse/devices/imt"
	"github.com/zc8-io/zc8/packages/go-parse/devices/intelbras"
	"github.com/zc8-io/zc8/packages/go-parse/devices/khomp"
	"github.com/zc8-io/zc8/packages/go-parse/devices/kron"
	"github.com/zc8-io/zc8/packages/go-parse/devices/milesight"
	"github.com/zc8-io/zc8/packages/go-parse/record"
)

type customParser func(model, submodel, message, deviceID string) []record.SensorDataRecord
type lnsParser func(model, submodel string, payload []byte, deviceID, provider string, port uint64, ts time.Time) []record.SensorDataRecord

var customParsers = map[string]customParser{
	// WebLab ESP32 rigs over NATS (DECISIONS.md D36): JSON frames, devices/imt/weblab.go.
	"WEBLAB_TANK": func(model, submodel, message, deviceID string) []record.SensorDataRecord {
		return imt.ParseWebLab(model, submodel, message, deviceID)
	},
	"WEBLAB_STEPPER": func(model, submodel, message, deviceID string) []record.SensorDataRecord {
		return imt.ParseWebLab(model, submodel, message, deviceID)
	},
	"WEBLAB_THERMAL": func(model, submodel, message, deviceID string) []record.SensorDataRecord {
		return imt.ParseWebLab(model, submodel, message, deviceID)
	},
	"KS3000_WIFI": func(model, submodel, message, deviceID string) []record.SensorDataRecord {
		return kron.Parse(model, submodel, message, deviceID)
	},
}

var lnsParsers = map[string]lnsParser{
	// DJI aircraft (D54): the OSD JSON DJI Pilot 2 publishes, forwarded by services/input/lns's DJI
	// bridge with provider "dji". One decoder for every DJI aircraft model; a new variant
	// (matrice4_e, matrice4_td...) is one more key here.
	// Video devices (D71): the gateway agent's readings of an Intelbras camera/recorder, relayed by
	// apps/api with provider "video" (devices/intelbras). Each model is one more key here.
	"VIP1130": intelbrasVideo,
	"VIP1230": intelbrasVideo,
	"MATRICE4_T": func(model, submodel string, payload []byte, deviceID, provider string, port uint64, ts time.Time) []record.SensorDataRecord {
		return dji.DecodeOSD(payload, deviceID, provider, ts)
	},
	// EV chargers (D60): OCPP MeterValues forwarded by services/input/ocpp with provider "ocpp". One
	// decoder for every OCPP charger (spec measurands); each model is one more key here.
	"TERRA_AC_W22":  ocppMeter,
	"EVLUNIC_PRO_M": ocppMeter,
	"EVLUNIC_PRO_S": ocppMeter,
	"DTL200": func(model, submodel string, payload []byte, deviceID, provider string, port uint64, ts time.Time) []record.SensorDataRecord {
		return khomp.Decode(model, submodel, payload, deviceID, provider, port, ts)
	},
	"NIT21LI_EMW104": func(model, submodel string, payload []byte, deviceID, provider string, port uint64, ts time.Time) []record.SensorDataRecord {
		return khomp.Decode(model, submodel, payload, deviceID, provider, port, ts)
	},
	"KS3000_LORA": func(model, submodel string, payload []byte, deviceID, provider string, port uint64, ts time.Time) []record.SensorDataRecord {
		return kron.Decode(model, submodel, payload, deviceID, provider, ts)
	},
	"EM300_DI": func(model, submodel string, payload []byte, deviceID, provider string, port uint64, ts time.Time) []record.SensorDataRecord {
		return milesight.Decode(model, submodel, payload, deviceID, provider, ts)
	},
	"EM500_SWL": func(model, submodel string, payload []byte, deviceID, provider string, port uint64, ts time.Time) []record.SensorDataRecord {
		return milesight.Decode(model, submodel, payload, deviceID, provider, ts)
	},
	"WS101": func(model, submodel string, payload []byte, deviceID, provider string, port uint64, ts time.Time) []record.SensorDataRecord {
		return milesight.Decode(model, submodel, payload, deviceID, provider, ts)
	},
	// WS101_SOS/WS101_SCENE: same wire protocol and decoder as WS101 (the
	// button's color/purpose isn't reported in the payload) — split by
	// device_model anyway, since it's a real hardware/deployment difference
	// worth having as its own queryable InfluxDB tag (e.g. "alert on any SOS
	// press across every SOS unit" without a per-device lookup). See
	// devices.json's comment on this device for the rationale.
	"WS101_SOS": func(model, submodel string, payload []byte, deviceID, provider string, port uint64, ts time.Time) []record.SensorDataRecord {
		return milesight.Decode(model, submodel, payload, deviceID, provider, ts)
	},
	"WS101_SCENE": func(model, submodel string, payload []byte, deviceID, provider string, port uint64, ts time.Time) []record.SensorDataRecord {
		return milesight.Decode(model, submodel, payload, deviceID, provider, ts)
	},
	"EM500_SMTC": func(model, submodel string, payload []byte, deviceID, provider string, port uint64, ts time.Time) []record.SensorDataRecord {
		return milesight.Decode(model, submodel, payload, deviceID, provider, ts)
	},
	"VS373": func(model, submodel string, payload []byte, deviceID, provider string, port uint64, ts time.Time) []record.SensorDataRecord {
		return milesight.Decode(model, submodel, payload, deviceID, provider, ts)
	},
	"AT101": func(model, submodel string, payload []byte, deviceID, provider string, port uint64, ts time.Time) []record.SensorDataRecord {
		return milesight.Decode(model, submodel, payload, deviceID, provider, ts)
	},
	"LNV3_SM3DL": func(model, submodel string, payload []byte, deviceID, provider string, port uint64, ts time.Time) []record.SensorDataRecord {
		return imt.Decode(model, submodel, payload, deviceID, provider, ts)
	},
	"LNV3_SVC": func(model, submodel string, payload []byte, deviceID, provider string, port uint64, ts time.Time) []record.SensorDataRecord {
		return imt.Decode(model, submodel, payload, deviceID, provider, ts)
	},
	// Aspect Midia Node-AM19: IMT's wire format, its own field meanings (devices/aspect).
	"NODE_AM19": func(model, submodel string, payload []byte, deviceID, provider string, port uint64, ts time.Time) []record.SensorDataRecord {
		return aspect.Decode(model, submodel, payload, deviceID, provider, ts)
	},
	"UC100": func(model, submodel string, payload []byte, deviceID, provider string, port uint64, ts time.Time) []record.SensorDataRecord {
		return milesight.Decode(model, submodel, payload, deviceID, provider, ts)
	},
	"UC300": func(model, submodel string, payload []byte, deviceID, provider string, port uint64, ts time.Time) []record.SensorDataRecord {
		return milesight.Decode(model, submodel, payload, deviceID, provider, ts)
	},
	"UC501": func(model, submodel string, payload []byte, deviceID, provider string, port uint64, ts time.Time) []record.SensorDataRecord {
		return milesight.Decode(model, submodel, payload, deviceID, provider, ts)
	},
	"UC511": func(model, submodel string, payload []byte, deviceID, provider string, port uint64, ts time.Time) []record.SensorDataRecord {
		return milesight.Decode(model, submodel, payload, deviceID, provider, ts)
	},
	"VS370": func(model, submodel string, payload []byte, deviceID, provider string, port uint64, ts time.Time) []record.SensorDataRecord {
		return milesight.Decode(model, submodel, payload, deviceID, provider, ts)
	},
	"AM103": func(model, submodel string, payload []byte, deviceID, provider string, port uint64, ts time.Time) []record.SensorDataRecord {
		return milesight.Decode(model, submodel, payload, deviceID, provider, ts)
	},
	"AM308": func(model, submodel string, payload []byte, deviceID, provider string, port uint64, ts time.Time) []record.SensorDataRecord {
		return milesight.Decode(model, submodel, payload, deviceID, provider, ts)
	},
	"VS121": func(model, submodel string, payload []byte, deviceID, provider string, port uint64, ts time.Time) []record.SensorDataRecord {
		return milesight.Decode(model, submodel, payload, deviceID, provider, ts)
	},
	"VS135": func(model, submodel string, payload []byte, deviceID, provider string, port uint64, ts time.Time) []record.SensorDataRecord {
		return milesight.Decode(model, submodel, payload, deviceID, provider, ts)
	},
}

func modelKey(model, submodel string) string {
	if submodel == "" {
		return strings.ToUpper(model)
	}
	return strings.ToUpper(model) + "_" + strings.ToUpper(submodel)
}

func lookupKeys(model, submodel string) []string {
	if strings.TrimSpace(submodel) == "" {
		return []string{strings.ToUpper(model)}
	}
	return []string{modelKey(model, submodel), strings.ToUpper(model)}
}

// ParseCustom routes custom JSON payloads by model/submodel.
func ParseCustom(model, submodel, message, deviceID string) ([]record.SensorDataRecord, bool) {
	for _, k := range lookupKeys(model, submodel) {
		if parser, ok := customParsers[k]; ok {
			return parser(model, submodel, message, deviceID), true
		}
	}
	return nil, false
}

// DecodeLNS routes LNS binary payloads by model/submodel.
func DecodeLNS(model, submodel string, payload []byte, deviceID, provider string, port uint64, ts time.Time) ([]record.SensorDataRecord, bool) {
	for _, k := range lookupKeys(model, submodel) {
		if parser, ok := lnsParsers[k]; ok {
			return parser(model, submodel, payload, deviceID, provider, port, ts), true
		}
	}
	return nil, false
}

func ocppMeter(model, submodel string, payload []byte, deviceID, provider string, port uint64, ts time.Time) []record.SensorDataRecord {
	return ocpp.DecodeMeterValue(payload, deviceID, provider, ts)
}

func intelbrasVideo(model, submodel string, payload []byte, deviceID, provider string, port uint64, ts time.Time) []record.SensorDataRecord {
	return intelbras.Decode(model, submodel, payload, deviceID, provider, ts)
}
