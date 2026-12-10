// Package intelbras decodes Intelbras video devices (DECISIONS.md D71): cameras and recorders whose
// readings the video gateway's agent (services/zctv-agent) sends through apps/api to ingest.{org}.{device}
// with provider "video". The payload is zc8's own JSON, not a vendor frame:
//
//	{"kind":"check","reachable":true}    the agent's minute check: did the device answer RTSP?
//	{"kind":"event","text":"..."}        one event body exactly as the device's event stream sent it
//
// Event text is the device's own format and is decoded only for shapes read from a real device
// (video.go); anything else is dropped, never guessed.
package intelbras

import (
	"encoding/json"
	"strings"
	"time"

	"github.com/zc8-io/zc8/packages/go-parse/record"
)

// Base model name of each decoder key (lowercase; buildSensorPoints merges the submodel).
var decoders = map[string]string{
	"VIP1130": "vip1130",
	"VIP1230": "vip1230",
}

type reading struct {
	Kind      string `json:"kind"`
	Reachable *bool  `json:"reachable"`
	Text      string `json:"text"`
}

// Decode is the registry's entry point for every Intelbras video model.
func Decode(model, submodel string, payload []byte, deviceID, provider string, ts time.Time) []record.SensorDataRecord {
	// the registry passes the device profile's names as stored (lowercase): match on uppercase keys
	model, submodel = strings.ToUpper(strings.TrimSpace(model)), strings.ToUpper(strings.TrimSpace(submodel))
	key := model
	if submodel != "" {
		key += "_" + submodel
	}
	dm, ok := decoders[key]
	if !ok {
		if dm, ok = decoders[model]; !ok {
			return nil
		}
	}
	var r reading
	if json.Unmarshal(payload, &r) != nil {
		return nil
	}
	switch r.Kind {
	case "check":
		if r.Reachable == nil {
			return nil
		}
		return []record.SensorDataRecord{record.NewBool(record.ST.Reachable, dm, deviceID, provider, *r.Reachable, ts)}
	case "event":
		return decodeEvent(dm, r.Text, deviceID, provider, ts)
	}
	return nil
}
