package intelbras

import (
	"time"

	"github.com/zc8-io/zc8/packages/go-parse/record"
)

// decodeEvent turns one event body from the device's event stream (/cgi-bin/eventManager.cgi attach)
// into records. Filled in only from bodies captured on a real device: until then, nothing is decoded.
func decodeEvent(dm, text, deviceID, provider string, ts time.Time) []record.SensorDataRecord {
	return nil
}
