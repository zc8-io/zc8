package registry

import (
	"encoding/hex"
	"testing"
	"time"
)

// The registry routes device_model "node_am19" (catalog code, lowercase, no submodel) to devices/aspect.
func TestRoutesNodeAM19(t *testing.T) {
	payload, _ := hex.DecodeString("0b088e2a0d033d0d0fff0100e10202d00c0cde") // a real SmartLight uplink
	recs, ok := DecodeLNS("node_am19", "", payload, "dev-1", "chirpstackv4", 100, time.Now())
	if !ok || len(recs) != 6 {
		t.Fatalf("ok=%v, %d records", ok, len(recs))
	}
}
