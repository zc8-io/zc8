package internal

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"log"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"github.com/nats-io/nats.go/jetstream"

	proto "github.com/zc8-io/zc8/packages/go-proto"
)

// NATSForwarder publishes a registered device's uplink to JetStream ingest.{org}.{device} -- the
// LoRaWAN payload bytes, fPort and time, provider "chirpstackv4" -- where services/parser decodes
// it with the same packages/go-parse decoders services/input/mqtt uses. ChirpStack -> NATS
// directly, no infra-broker hop. Same Nats-Msg-Id scheme as services/input/mqtt's parallel-run
// tap (ingest.go there), so one frame published by both paths is stored once.
type NATSForwarder struct {
	JS                         jetstream.JetStream
	Published, Failed, Skipped atomic.Int64
}

func token(uuid string) string { return strings.ReplaceAll(strings.ToLower(uuid), "-", "") }

// EventID: the frame's identity (device, port, time, payload); a redelivery maps to the same id.
func EventID(device string, port uint64, ts time.Time, raw []byte) string {
	h := sha256.New()
	h.Write([]byte(device + "|" + strconv.FormatUint(port, 10) + "|" + ts.UTC().Format(time.RFC3339Nano) + "|"))
	h.Write(raw)
	return device + "-" + hex.EncodeToString(h.Sum(nil))[:16]
}

// Envelope builds the ingest subject and message for one uplink (pure; ingest_test.go).
func Envelope(server Server, d Device, ev *Event) (string, proto.IngestEnvelope, bool) {
	if d.DeviceID == "" || server.OrgID == "" || ev.FPort == nil || len(ev.Data) == 0 {
		return "", proto.IngestEnvelope{}, false
	}
	org, device := token(server.OrgID), token(d.DeviceID)
	ts := ev.Time
	if ts.IsZero() {
		ts = time.Now().UTC()
	}
	port := uint64(*ev.FPort)
	env := proto.IngestEnvelope{
		EventID: EventID(device, port, ts, ev.Data), Org: org, Device: device,
		Provider: providerOf(server), Port: port, Raw: ev.Data, Timestamp: ts,
	}
	return "ingest." + org + "." + device, env, true
}

func (f *NATSForwarder) Forward(server Server, d Device, ev *Event) {
	subject, env, ok := Envelope(server, d, ev)
	if !ok {
		f.Skipped.Add(1)
		return
	}
	body, err := json.Marshal(env)
	if err != nil {
		f.Failed.Add(1)
		return
	}
	ack, err := f.JS.PublishAsync(subject, body, jetstream.WithMsgID(env.EventID))
	if err != nil {
		f.Failed.Add(1)
		log.Printf("[ingest] publish %s: %v", env.EventID, err)
		return
	}
	go func() {
		select {
		case <-ack.Ok():
			f.Published.Add(1)
		case err := <-ack.Err():
			f.Failed.Add(1)
			log.Printf("[ingest] %s not acked: %v", env.EventID, err)
		case <-time.After(10 * time.Second):
			f.Failed.Add(1)
		}
	}()
}
