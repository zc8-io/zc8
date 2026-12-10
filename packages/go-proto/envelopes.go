// Package proto defines the wire envelopes apps/docs/src/content/docs/engineering/nats-design.md §2 names (IngestEnvelope,
// DecodedPayload, CommandEnvelope, CommandAck, ServiceEvent) plus the compact rt/pub chart
// point and the KV LAST/GAPS value shapes. GAP (see apps/docs/src/content/docs/engineering/nats-changes.md): §11 says "keep the
// existing protobufs; add fields rather than new envelopes", but no .proto files exist anywhere
// in this repo and neither protoc nor buf is installed -- there is nothing to keep. These are
// JSON-encoded Go structs with the same field set a .proto message would have; swapping to real
// protobuf later only touches this package and each call to json.Marshal/Unmarshal below, never
// the subjects or the services that publish/consume them.
package proto

import "time"

// IngestEnvelope is what devices (plain) and adapters (with ack) publish to
// ingest.{org}.{device}. Seq is the device's own monotonically increasing counter -- adapters
// bridging a protocol without one (e.g. a LoRaWAN uplink) leave it 0, which means "no gap
// tracking for this message" rather than "sequence zero".
type IngestEnvelope struct {
	EventID        string    `json:"event_id"`
	Org            string    `json:"org"`
	Device         string    `json:"device"`
	Provider       string    `json:"provider"`
	DeviceModel    string    `json:"device_model,omitempty"`
	DeviceSubmodel string    `json:"device_submodel,omitempty"`
	Port           uint64    `json:"port,omitempty"`
	Seq            uint64    `json:"seq,omitempty"`
	Raw            []byte    `json:"raw"`
	Timestamp      time.Time `json:"timestamp"`
}

// SensorRecord mirrors packages/go-parse/record.SensorDataRecord's fields that matter once
// decoded -- device_model there is the merged lowercase model+submodel tag, unlike
// IngestEnvelope.DeviceModel/DeviceSubmodel above, which are kept apart for registry lookup.
type SensorRecord struct {
	SensorType  string   `json:"sensor_type"`
	ValueType   string   `json:"value_type"` // "float" | "int" | "bool"
	ValueFloat  *float64 `json:"value_float,omitempty"`
	ValueInt    *int64   `json:"value_int,omitempty"`
	ValueBool   *bool    `json:"value_bool,omitempty"`
	DeviceModel string   `json:"device_model"`
	Provider    string   `json:"provider,omitempty"`
	SensorID    string   `json:"sensor_id,omitempty"`
	AssetID     string   `json:"asset_id,omitempty"`
	DevEUI      string   `json:"dev_eui,omitempty"`
	// D79: the kind of data (iot, ev, vehicle, testbench, manufacturing, weblab) -- which InfluxDB
	// databases it belongs in. Stamped by the parser from the registry; empty only from older parsers.
	DataClass string `json:"data_class,omitempty"`
}

// DecodedPayload is what the parser publishes to data.{org}.{team}.{vis}.{device} (stream
// DATA), with the same Nats-Msg-Id as the IngestEnvelope it was decoded from.
type DecodedPayload struct {
	EventID    string         `json:"event_id"`
	Org        string         `json:"org"`
	Team       string         `json:"team"`
	Device     string         `json:"device"`
	Visibility string         `json:"visibility"` // "t" | "o" | "p"
	Backfill   bool           `json:"backfill"`
	Timestamp  time.Time      `json:"timestamp"`
	Records    []SensorRecord `json:"records"`
}

// RtPoint is the compact chart payload published to rt.{org}.{team}.{vis}.{device} and
// pub.{dashboard}.{widget}. Bool/int values collapse to float64 for uniform charting.
type RtPoint struct {
	Device     string    `json:"device"`
	SensorType string    `json:"sensor_type"`
	Value      float64   `json:"value"`
	Timestamp  time.Time `json:"timestamp"`
}

// EvtMessage is the small JSON published to evt.{org}.{device}.{event} ("online"/"offline").
type EvtMessage struct {
	Event     string    `json:"event"`
	Org       string    `json:"org"`
	Device    string    `json:"device"`
	Timestamp time.Time `json:"timestamp"`
}

// CommandEnvelope is published by the API to commands.{org}.{device} (stream COMMANDS) and
// forwarded by the dispatcher as a core request to cmd.{org}.{device}.
type CommandEnvelope struct {
	CommandID string            `json:"command_id"`
	Org       string            `json:"org"`
	Device    string            `json:"device"`
	Name      string            `json:"name"`
	Args      map[string]string `json:"args,omitempty"`
	IssuedAt  time.Time         `json:"issued_at"`
}

// CommandAck is the device's reply to a CommandEnvelope request.
type CommandAck struct {
	CommandID string    `json:"command_id"`
	OK        bool      `json:"ok"`
	Error     string    `json:"error,omitempty"`
	AckedAt   time.Time `json:"acked_at"`
}

// ServiceEvent is published by every service to svc.{user}.{instance} every 10s.
type ServiceEvent struct {
	User      string    `json:"user"`
	Instance  string    `json:"instance"`
	Status    string    `json:"status"` // "up"
	Timestamp time.Time `json:"timestamp"`
}

// GapsState is the JSON value stored under KV GAPS at key {org}.{device}: the highest
// contiguous sequence number seen and any ranges still missing below it (inclusive bounds).
type GapsState struct {
	LastSeq uint64      `json:"last_seq"`
	Gaps    [][2]uint64 `json:"gaps,omitempty"`
}

// LastState is the JSON value stored under KV LAST at key {org}.{device}: the newest value of
// EACH sensor type the device reported (last.go Merge), not just its newest message -- a meter
// that sends a few measurements per uplink (Kron KS3000 over LoRa) keeps all of them.
// Timestamp = the newest reading of any type; Times = per sensor type (absent in states written
// before Merge existed: their records count as of Timestamp).
type LastState struct {
	Timestamp time.Time            `json:"timestamp"`
	Records   []SensorRecord       `json:"records"`
	Times     map[string]time.Time `json:"times,omitempty"`
}
