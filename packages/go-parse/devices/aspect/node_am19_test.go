package aspect

import (
	"encoding/hex"
	"math"
	"testing"
	"time"

	"github.com/zc8-io/zc8/packages/go-parse/record"
)

func decodeHex(t *testing.T, h string) map[string]record.SensorDataRecord {
	t.Helper()
	b, err := hex.DecodeString(h)
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]record.SensorDataRecord{}
	for _, r := range Decode("node_am19", "", b, "dev-1", "chirpstackv4", time.Now()) {
		got[r.SensorType] = r
	}
	return got
}

func num(r record.SensorDataRecord) float64 {
	if r.ValueInt != nil {
		return float64(*r.ValueInt)
	}
	if r.ValueFloat != nil {
		return *r.ValueFloat
	}
	return math.NaN()
}

func near(a, b, tol float64) bool { return math.Abs(a-b) <= tol }

func TestNodeAM19Example(t *testing.T) {
	// The frame from the user's description.
	// The DHT11 pair is 0/0 (no answer): not written.
	got := decodeHex(t, "0b0000000d024d0d07210100000200000c0903")
	st := record.ST
	for _, k := range []string{st.AirTemp, st.AirRH} {
		if _, ok := got[k]; ok {
			t.Errorf("%s written for a DHT11 that didn't answer", k)
		}
	}
	cases := []struct {
		st   string
		want float64
		tol  float64
	}{
		{st.MotionCount, 0, 0},
		{st.Illuminance, 140000000000000 * math.Pow(589, -3.746), 1e-6},
		{st.BatteryVoltage, 1825 * 0.03637 / 10, 1e-9}, // 6.637 V
		{st.BoardVoltage, 2.307, 1e-9},
	}
	if len(got) != len(cases) {
		t.Fatalf("got %d records, want %d: %v", len(got), len(cases), got)
	}
	for _, c := range cases {
		r, ok := got[c.st]
		if !ok {
			t.Errorf("%s missing", c.st)
			continue
		}
		if !near(num(r), c.want, c.tol) {
			t.Errorf("%s = %v, want %v", c.st, num(r), c.want)
		}
		if r.DeviceModel != "node_am19" {
			t.Errorf("%s device_model = %q", c.st, r.DeviceModel)
		}
	}
}

func TestNodeAM19FieldUplink(t *testing.T) {
	// A real SmartLight uplink (f_port 100).
	got := decodeHex(t, "0b088e2a0d033d0d0fff0100e10202d00c0cde")
	st := record.ST
	if v := num(got[st.MotionCount]); v != 0x088e2a {
		t.Errorf("motion_count = %v", v)
	}
	if v := num(got[st.AirTemp]); !near(v, 22.5, 1e-9) {
		t.Errorf("air_temp = %v", v)
	}
	if v := num(got[st.AirRH]); !near(v, 72.0, 1e-9) {
		t.Errorf("air_rh = %v", v)
	}
	if v := num(got[st.BoardVoltage]); !near(v, 3.294, 1e-9) {
		t.Errorf("board_voltage = %v", v)
	}
	if v := num(got[st.Illuminance]); !near(v, 140000000000000*math.Pow(829, -3.746), 1e-6) {
		t.Errorf("illuminance = %v", v)
	}
}

func TestNodeAM19ZeroLDRSkipped(t *testing.T) {
	got := decodeHex(t, "0b0000010d00000d07210100fa0201f40c0cde")
	if _, ok := got[record.ST.Illuminance]; ok {
		t.Error("illuminance written for a zero LDR reading")
	}
	if len(got) != 5 {
		t.Errorf("got %d records, want 5", len(got))
	}
}
