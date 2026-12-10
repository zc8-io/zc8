// Package aspect decodes Aspect Midia LoRaWAN nodes. They speak IMT's tag
// protocol byte for byte (devices/imt), so the frame is parsed by imt.Parse
// and only the meaning of each field is decided here, per model.
package aspect

import (
	"log"
	"strings"
	"time"

	"github.com/zc8-io/zc8/packages/go-parse/devices/imt"
	"github.com/zc8-io/zc8/packages/go-parse/record"
)

type modelDecoder func(imt.IMT, string, string, time.Time) []record.SensorDataRecord

var modelDecoders = map[string]modelDecoder{
	"NODE_AM19": decodeNodeAM19,
}

// Decode routes an Aspect Midia payload to the registered model+submodel decoder.
func Decode(deviceModel, deviceSubmodel string, payload []byte, deviceID, provider string, ts time.Time) []record.SensorDataRecord {
	key := strings.ToUpper(strings.TrimSpace(deviceModel))
	if sub := strings.ToUpper(strings.TrimSpace(deviceSubmodel)); sub != "" {
		key += "_" + sub
	}
	if decoder, ok := modelDecoders[key]; ok {
		return decoder(imt.Parse(payload), deviceID, provider, ts)
	}
	log.Printf("[aspect] no decoder registered for model %s submodel %s", deviceModel, deviceSubmodel)
	return nil
}
