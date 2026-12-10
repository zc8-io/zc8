package aspect

import (
	"math"
	"time"

	"github.com/zc8-io/zc8/packages/go-parse/devices/imt"
	"github.com/zc8-io/zc8/packages/go-parse/record"
)

// decodeNodeAM19 reads Aspect Midia's Node-AM19 (smart light node). Its
// uplink is always the same IMT-format frame, e.g.
//
//	0b 000000  0d 024d  0d 0721  01 0000  02 0000  0c 0903
//
//	0x0B         motion_count     PIR detections, cumulative 24-bit counter
//	0x0D (1st)   illuminance      LDR reading x -> 1.4e14 * x^-3.746 lux
//	0x0D (2nd)   battery_voltage  lamp battery, x * 0.03637 / 10 V (no range
//	                              clamp: the limits are the user's, in alerts)
//	0x01         air_temp         DHT11, °C (x / 10, done by the parser)
//	0x02         air_rh           DHT11, % (x / 10, done by the parser)
//	                              both 0 = the DHT11 didn't answer: neither written
//	0x0C         board_voltage    V (x / 1000, done by the parser)
func decodeNodeAM19(data imt.IMT, deviceID, provider string, ts time.Time) []record.SensorDataRecord {
	const dm = "node_am19"
	st := record.ST
	out := []record.SensorDataRecord{
		record.NewInt(st.MotionCount, dm, deviceID, provider, int64(data.X_0B), ts),
	}
	// A zero reading has no illuminance (x^-3.746 is infinite): skipped, not
	// written as a value InfluxDB can't store.
	if data.X_0D_0 > 0 {
		lux := 140000000000000 * math.Pow(float64(data.X_0D_0), -3.746)
		out = append(out, record.NewFloat(st.Illuminance, dm, deviceID, provider, lux, ts))
	}
	out = append(out,
		record.NewFloat(st.BatteryVoltage, dm, deviceID, provider, float64(data.X_0D_1)*0.03637/10, ts),
		record.NewFloat(st.BoardVoltage, dm, deviceID, provider, data.X_0C, ts),
	)
	// A DHT11 that didn't answer reports 0 °C and 0 %RH (0 %RH is outside its
	// 20-90 % range, so the pair can't be a real reading).
	if data.X_01_0 != 0 || data.X_02 != 0 {
		out = append(out,
			record.NewFloat(st.AirTemp, dm, deviceID, provider, data.X_01_0, ts),
			record.NewFloat(st.AirRH, dm, deviceID, provider, data.X_02, ts),
		)
	}
	return out
}

// DecodeNodeAM19 decodes Aspect Midia Node-AM19 binary payloads from LoRaWAN uplinks.
func DecodeNodeAM19(payload []byte, deviceID, provider string, ts time.Time) []record.SensorDataRecord {
	return decodeNodeAM19(imt.Parse(payload), deviceID, provider, ts)
}
