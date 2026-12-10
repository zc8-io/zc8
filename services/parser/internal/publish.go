// Publishing the parser's five outputs: DATA (stream), rt/pub (core, live only), evt
// (online/offline), LAST/GAPS (KV, see kv.go). synchronous Publish is used throughout (not the
// async-bounded-in-flight pattern apps/docs/src/content/docs/engineering/nats-design.md §3 suggests as an optimization): the
// parser's pull loop already processes one INGEST message at a time, so there is no batch to
// pipeline -- correctness (every publish's ack observed before the INGEST message is acked)
// matters more here than the extra throughput async publishing would buy.
package internal

import (
	"sync/atomic"

	"context"
	"encoding/json"
	"fmt"
	pgdir "github.com/zc8-io/zc8/packages/go-infra/postgres"
	"time"

	"github.com/nats-io/nats.go"
	"github.com/nats-io/nats.go/jetstream"

	proto "github.com/zc8-io/zc8/packages/go-proto"
)

type Publisher struct {
	NC   *nats.Conn
	JS   jetstream.JetStream
	Gaps jetstream.KeyValue
	Last jetstream.KeyValue
	// Bindings: which public dashboard widgets show a device's sensors (packages/go-infra/postgres
	// PublicBindings, cached 60s). nil (no database) = pub.* stays a no-op.
	Bindings func(device string) ([]pgdir.PublicBinding, error)

	publicSent atomic.Int64
}

// PublicSent is how many pub.* points this publisher has sent (logged by main's heartbeat).
func (p *Publisher) PublicSent() int64 { return p.publicSent.Load() }

// PublishDecoded writes the DecodedPayload to stream DATA (dedup'd by eventID, same id as the
// IngestEnvelope it was decoded from) and, unless it's a backfill batch, the compact rt/pub
// points for live dashboards.
func (p *Publisher) PublishDecoded(ctx context.Context, payload proto.DecodedPayload, eventID string) error {
	// {vis} (t|o|p) sits in the DATA subject like it does in rt.*, so NATS permissions/consumer
	// filters can grant "only another org's public data" (apps/docs/src/content/docs/engineering/decisions.md D1).
	subject := fmt.Sprintf("data.%s.%s.%s.%s", payload.Org, payload.Team, payload.Visibility, payload.Device)
	raw, err := json.Marshal(payload)
	if err != nil {
		return fmt.Errorf("marshal DecodedPayload: %w", err)
	}
	if _, err := p.JS.Publish(ctx, subject, raw, jetstream.WithMsgID(eventID)); err != nil {
		return fmt.Errorf("publish DATA: %w", err)
	}

	if payload.Backfill {
		return nil
	}
	rtSubject := fmt.Sprintf("rt.%s.%s.%s.%s", payload.Org, payload.Team, payload.Visibility, payload.Device)
	for _, rec := range payload.Records {
		pt := proto.RtPoint{Device: payload.Device, SensorType: rec.SensorType, Value: collapseValue(rec), Timestamp: payload.Timestamp}
		rtRaw, err := json.Marshal(pt)
		if err != nil {
			return fmt.Errorf("marshal RtPoint: %w", err)
		}
		if err := p.NC.Publish(rtSubject, rtRaw); err != nil {
			return fmt.Errorf("publish rt: %w", err)
		}
	}
	return nil
}

// PublishPublic fans a decoded payload out to pub.{dashboard}.{widget} for every public
// dashboard series widget showing one of its sensor types (DECISIONS.md D11) -- what public share
// links subscribe to (nats-auth grants a zp1_ token pub.{its dashboard}.> only). Same compact
// RtPoint as rt.*; skipped for backfill. A dashboard binds sensors by id; the index resolves them
// to (device, sensor_type), which is what a decoded record carries.
func (p *Publisher) PublishPublic(_ context.Context, payload proto.DecodedPayload) error {
	if p.Bindings == nil || payload.Backfill {
		return nil
	}
	bindings, err := p.Bindings(payload.Device)
	if err != nil {
		return fmt.Errorf("public bindings: %w", err)
	}
	if len(bindings) == 0 {
		return nil
	}
	for _, rec := range payload.Records {
		var raw []byte
		for _, b := range bindings {
			if b.SensorType != rec.SensorType {
				continue
			}
			if raw == nil {
				pt := proto.RtPoint{Device: payload.Device, SensorType: rec.SensorType, Value: collapseValue(rec), Timestamp: payload.Timestamp}
				if raw, err = json.Marshal(pt); err != nil {
					return fmt.Errorf("marshal RtPoint: %w", err)
				}
			}
			if err := p.NC.Publish(fmt.Sprintf("pub.%s.%d", b.Dashboard, b.Widget), raw); err != nil {
				return fmt.Errorf("publish pub: %w", err)
			}
			p.publicSent.Add(1)
		}
	}
	return nil
}

// PublishEvt publishes to evt.{org}.{device}.{event}.
func (p *Publisher) PublishEvt(org, device, event string) error {
	msg := proto.EvtMessage{Event: event, Org: org, Device: device, Timestamp: time.Now()}
	raw, err := json.Marshal(msg)
	if err != nil {
		return err
	}
	return p.NC.Publish(fmt.Sprintf("evt.%s.%s.%s", org, device, event), raw)
}

// Heartbeat publishes a ServiceEvent to svc.{user}.{instance} (apps/docs/src/content/docs/engineering/nats-design.md §8: every
// service, every 10s).
func (p *Publisher) Heartbeat(user, instance string) error {
	ev := proto.ServiceEvent{User: user, Instance: instance, Status: "up", Timestamp: time.Now()}
	raw, err := json.Marshal(ev)
	if err != nil {
		return err
	}
	return p.NC.Publish(fmt.Sprintf("svc.%s.%s", user, instance), raw)
}

func collapseValue(r proto.SensorRecord) float64 {
	switch {
	case r.ValueFloat != nil:
		return *r.ValueFloat
	case r.ValueInt != nil:
		return float64(*r.ValueInt)
	case r.ValueBool != nil:
		if *r.ValueBool {
			return 1
		}
		return 0
	default:
		return 0
	}
}
