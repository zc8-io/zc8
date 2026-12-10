package internal

import (
	"time"

	proto "github.com/zc8-io/zc8/packages/go-proto"
)

// Event is what leaves zc8 through a webhook or MQTT (DECISIONS.md D48): one device's readings
// taken at one instant, plain JSON, ids as zc8 uses them everywhere (32-hex subject tokens).
type Event struct {
	Org        string    `json:"org"`
	Team       string    `json:"team,omitempty"`
	Device     string    `json:"device"`
	Visibility string    `json:"visibility"`
	Timestamp  time.Time `json:"timestamp"`
	Backfill   bool      `json:"backfill,omitempty"`
	Readings   []Reading `json:"readings"`
}

type Reading struct {
	SensorType string `json:"sensorType"`
	Value      any    `json:"value"`
	SensorID   string `json:"sensorId,omitempty"`
	AssetID    string `json:"assetId,omitempty"`
}

func value(r proto.SensorRecord) any {
	switch {
	case r.ValueFloat != nil:
		return *r.ValueFloat
	case r.ValueInt != nil:
		return *r.ValueInt
	case r.ValueBool != nil:
		return *r.ValueBool
	}
	return nil
}

// ToEvent keeps the records this service's routes allow (nil when none).
func ToEvent(p proto.DecodedPayload, keep func(sensorType string) bool) *Event {
	e := Event{Org: p.Org, Team: p.Team, Device: p.Device, Visibility: p.Visibility, Timestamp: p.Timestamp, Backfill: p.Backfill}
	for _, r := range p.Records {
		if keep(r.SensorType) {
			e.Readings = append(e.Readings, Reading{SensorType: r.SensorType, Value: value(r), SensorID: r.SensorID, AssetID: r.AssetID})
		}
	}
	if len(e.Readings) == 0 {
		return nil
	}
	return &e
}
