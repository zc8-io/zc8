package intelbras

import (
	"testing"
	"time"
)

func TestCheck(t *testing.T) {
	ts := time.Date(2026, 12, 2, 12, 0, 0, 0, time.UTC)
	for _, c := range []struct {
		in   string
		want *bool
	}{
		{`{"kind":"check","reachable":true}`, ptr(true)},
		{`{"kind":"check","reachable":false}`, ptr(false)},
		{`{"kind":"check"}`, nil},
		{`{"kind":"other"}`, nil},
		{`not json`, nil},
	} {
		recs := Decode("VIP1130", "", []byte(c.in), "dev", "video", ts)
		if c.want == nil {
			if len(recs) != 0 {
				t.Errorf("%s: want nothing, got %+v", c.in, recs)
			}
			continue
		}
		if len(recs) != 1 || recs[0].SensorType != "reachable" || *recs[0].ValueBool != *c.want || recs[0].DeviceModel != "vip1130" {
			t.Errorf("%s: got %+v", c.in, recs)
		}
	}
	// as the parser passes it: the device profile's lowercase code
	if recs := Decode("vip1130", "", []byte(`{"kind":"check","reachable":true}`), "dev", "video", ts); len(recs) != 1 {
		t.Errorf("lowercase model not decoded: %+v", recs)
	}
	if recs := Decode("VIP9999", "", []byte(`{"kind":"check","reachable":true}`), "dev", "video", ts); recs != nil {
		t.Errorf("unknown model decoded: %+v", recs)
	}
}

func ptr(b bool) *bool { return &b }
