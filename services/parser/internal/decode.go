// Decode: packages/go-parse/devices/registry.DecodeLNS wrapped to produce proto.SensorRecord
// instead of record.SensorDataRecord. Device model/submodel come from the device profile (set
// at provisioning), never guessed from the payload -- same rule services/input/mqtt follows
// per CLAUDE.md's decode chain.
package internal

import (
	"fmt"
	"time"

	"github.com/zc8-io/zc8/packages/go-parse/devices/registry"
	"github.com/zc8-io/zc8/packages/go-parse/record"
	proto "github.com/zc8-io/zc8/packages/go-proto"
)

// Decode runs the device's decoder once. envProvider is the frame's own provider as the adapter
// saw it (chirpstackv4, everynet, custom, http, ...) and wins over the device profile's -- so
// points migrated from services/input/mqtt keep the exact `provider` tag the direct path wrote.
// "custom" frames are raw JSON from direct-MQTT devices (registry.ParseCustom, which reads its own
// timestamp); everything else is binary for the LNS decoders.
func Decode(profile DeviceProfile, envProvider, deviceID string, port uint64, raw []byte, ts time.Time) ([]proto.SensorRecord, error) {
	provider := profile.Provider
	if envProvider != "" {
		provider = envProvider
	}
	var records []record.SensorDataRecord
	var ok bool
	if provider == "custom" {
		records, ok = registry.ParseCustom(profile.DeviceModel, profile.DeviceSubmodel, string(raw), deviceID)
	} else {
		records, ok = registry.DecodeLNS(profile.DeviceModel, profile.DeviceSubmodel, raw, deviceID, provider, port, ts)
	}
	if !ok {
		return nil, fmt.Errorf("no decoder for device_model=%q device_submodel=%q provider=%q", profile.DeviceModel, profile.DeviceSubmodel, provider)
	}
	for i := range records {
		records[i].Provider = provider
	}
	return toSensorRecords(resolveChannels(profile, records)), nil
}

// resolveChannels: Modbus readings (UC100/UC300) carry a channel number, not a sensor type -- what a channel is
// wired to is registry configuration (device_buses + modbus_channels). A configured channel gets its sensor's
// type and id; anything still without a sensor type (an unconfigured Modbus channel, a UC300 IO channel) is
// dropped and counted, never published with an empty sensor_type.
func resolveChannels(profile DeviceProfile, in []record.SensorDataRecord) []record.SensorDataRecord {
	out := in[:0]
	for _, r := range in {
		if r.SensorType == "" && r.ModbusChannel > 0 {
			if c, ok := profile.ModbusChannels[r.ModbusChannel]; ok && c.SensorType != "" {
				r.SensorType, r.SensorID = c.SensorType, c.SensorID
			}
		}
		if r.SensorType == "" {
			kind := "modbus"
			if r.IOChannel > 0 {
				kind = "io"
			}
			mUnresolved.Inc(kind)
			continue
		}
		out = append(out, r)
	}
	return out
}

func toSensorRecords(records []record.SensorDataRecord) []proto.SensorRecord {
	out := make([]proto.SensorRecord, len(records))
	for i, r := range records {
		out[i] = proto.SensorRecord{
			SensorType:  r.SensorType,
			ValueType:   r.ValueType,
			ValueFloat:  r.ValueFloat,
			ValueInt:    r.ValueInt,
			ValueBool:   r.ValueBool,
			DeviceModel: r.DeviceModel,
			Provider:    r.Provider,
			SensorID:    r.SensorID,
			AssetID:     r.AssetID,
			DevEUI:      r.DevEUI,
		}
	}
	return out
}
