// The parser's consume loop: durable pull consumer "parser" on INGEST, decode once, fan out to
// DATA/rt/pub/LAST/GAPS/evt, ack only once every write has been acknowledged. Several parser
// replicas share this one durable name (apps/docs/src/content/docs/engineering/nats-design.md §3) by each calling Messages() on
// it independently; the server splits deliveries between them.
package internal

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"sync"
	"time"

	"github.com/nats-io/nats.go/jetstream"

	"github.com/zc8-io/zc8/packages/go-infra/nats/obs"
	proto "github.com/zc8-io/zc8/packages/go-proto"
)

// Metrics (DECISIONS.md D52). outcome: ok | malformed | unknown_device | decode_error | nak.
var (
	mMessages = obs.NewCounter("zc8_parser_messages_total", "INGEST messages handled, by outcome.", "outcome")
	mRecords  = obs.NewCounter("zc8_parser_records_total", "Decoded sensor records published to DATA.", "model")
	// readings dropped because no sensor type could be resolved: modbus (an unconfigured channel) | io (UC300 IO)
	mUnresolved = obs.NewCounter("zc8_parser_unresolved_channels_total", "Channel readings dropped: no sensor configured for the channel.", "kind")
	mDecode     = obs.NewHistogram("zc8_parser_decode_seconds", "Time to decode one message.", []float64{0.0001, 0.0005, 0.001, 0.005, 0.01, 0.05, 0.1}, "model")
	mHandle     = obs.NewHistogram("zc8_parser_handle_seconds", "Time from receipt to ack (decode + every write).", nil)
)

const offlineAfter = 2 * time.Minute

type Parser struct {
	JS       jetstream.JetStream
	Profiles DeviceProfiles
	Pub      *Publisher

	mu       sync.Mutex
	lastSeen map[string]time.Time // "org.device" -> last live message time, for evt online/offline
}

// BindConsumer looks up the existing INGEST stream (failing clearly if ops hasn't created it
// yet, per §3's "services ... create only their own durable consumers; if a stream is missing,
// fail with a clear error") and creates/binds this replica's view of the shared "parser"
// durable consumer.
func BindConsumer(ctx context.Context, js jetstream.JetStream) (jetstream.Consumer, error) {
	if _, err := js.Stream(ctx, "INGEST"); err != nil {
		return nil, fmt.Errorf("stream INGEST not found -- it must already exist (created by infra/nats/reference/03-streams.sh, never by application code): %w", err)
	}
	cons, err := js.CreateOrUpdateConsumer(ctx, "INGEST", jetstream.ConsumerConfig{
		Durable:       "parser",
		AckPolicy:     jetstream.AckExplicitPolicy,
		AckWait:       30 * time.Second,
		MaxAckPending: 512,
	})
	if err != nil {
		return nil, fmt.Errorf("bind consumer \"parser\" on stream INGEST: %w", err)
	}
	return cons, nil
}

// Run consumes until ctx is canceled.
func (p *Parser) Run(ctx context.Context, cons jetstream.Consumer) error {
	p.lastSeen = map[string]time.Time{}
	go p.sweepOffline(ctx)

	iter, err := cons.Messages()
	if err != nil {
		return fmt.Errorf("start consuming: %w", err)
	}
	defer iter.Stop()

	for {
		msg, err := iter.Next()
		if err != nil {
			if ctx.Err() != nil {
				return nil
			}
			return fmt.Errorf("consume: %w", err)
		}
		p.handle(ctx, msg)
	}
}

func (p *Parser) handle(ctx context.Context, msg jetstream.Msg) {
	var env proto.IngestEnvelope
	if err := json.Unmarshal(msg.Data(), &env); err != nil {
		log.Printf("parser: dropping malformed envelope: %v", err)
		mMessages.Inc("malformed")
		_ = msg.Term()
		return
	}
	backfill := msg.Headers().Get("Zc8-Backfill") == "true"

	profile, err := p.Profiles.Lookup(env.Device)
	if err != nil {
		log.Printf("parser: dropping, unknown device %q: %v", env.Device, err)
		mMessages.Inc("unknown_device")
		_ = msg.Term()
		return
	}

	t0 := time.Now()
	records, err := Decode(profile, env.Provider, env.Device, env.Port, env.Raw, env.Timestamp)
	mDecode.Since(t0, modelOf(profile))
	if err != nil {
		log.Printf("parser: dropping, decode failed for device %q: %v", env.Device, err)
		mMessages.Inc("decode_error")
		_ = msg.Term()
		return
	}

	// D79: every record carries its data class, decided once here from the registry.
	for i := range records {
		records[i].DataClass = "iot"
		if profile.ClassOf != nil {
			records[i].DataClass = profile.ClassOf(records[i].SensorType)
		}
	}

	payload := proto.DecodedPayload{
		EventID: env.EventID, Org: profile.Org, Team: profile.Team, Device: env.Device,
		Visibility: profile.Visibility, Backfill: backfill, Timestamp: env.Timestamp, Records: records,
	}

	if err := p.Pub.PublishDecoded(ctx, payload, env.EventID); err != nil {
		log.Printf("parser: nak, publish DATA failed for device %q: %v", env.Device, err)
		mMessages.Inc("nak")
		_ = msg.NakWithDelay(2 * time.Second)
		return
	}
	if err := p.Pub.PublishPublic(ctx, payload); err != nil {
		log.Printf("parser: nak, publish pub failed for device %q: %v", env.Device, err)
		mMessages.Inc("nak")
		_ = msg.NakWithDelay(2 * time.Second)
		return
	}

	if err := UpdateLast(ctx, p.Pub.Last, profile.Org, env.Device, proto.LastState{Timestamp: env.Timestamp, Records: records}); err != nil {
		log.Printf("parser: nak, update LAST failed for device %q: %v", env.Device, err)
		mMessages.Inc("nak")
		_ = msg.NakWithDelay(2 * time.Second)
		return
	}
	if env.Seq != 0 {
		if err := UpdateGaps(ctx, p.Pub.Gaps, profile.Org, env.Device, env.Seq); err != nil {
			log.Printf("parser: nak, update GAPS failed for device %q: %v", env.Device, err)
			mMessages.Inc("nak")
			_ = msg.NakWithDelay(2 * time.Second)
			return
		}
	}

	if !backfill {
		p.markOnline(profile.Org, env.Device)
	}

	if err := msg.Ack(); err != nil {
		log.Printf("parser: ack failed for device %q: %v", env.Device, err)
	}
	mMessages.Inc("ok")
	mRecords.Add(float64(len(records)), modelOf(profile))
	mHandle.Since(t0)
}

func (p *Parser) markOnline(org, device string) {
	key := org + "." + device
	p.mu.Lock()
	_, wasKnown := p.lastSeen[key]
	p.lastSeen[key] = time.Now()
	p.mu.Unlock()
	if !wasKnown {
		if err := p.Pub.PublishEvt(org, device, "online"); err != nil {
			log.Printf("parser: publish evt online failed for %q: %v", key, err)
		}
	}
}

// sweepOffline periodically marks devices that haven't sent a live message in offlineAfter as
// offline, emitting evt once and forgetting them (a later message brings them back via
// markOnline above).
func (p *Parser) sweepOffline(ctx context.Context) {
	ticker := time.NewTicker(30 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			now := time.Now()
			var offline []string
			p.mu.Lock()
			for key, seen := range p.lastSeen {
				if now.Sub(seen) > offlineAfter {
					offline = append(offline, key)
					delete(p.lastSeen, key)
				}
			}
			p.mu.Unlock()
			for _, key := range offline {
				org, device, ok := splitOrgDevice(key)
				if !ok {
					continue
				}
				if err := p.Pub.PublishEvt(org, device, "offline"); err != nil {
					log.Printf("parser: publish evt offline failed for %q: %v", key, err)
				}
			}
		}
	}
}

func splitOrgDevice(key string) (org, device string, ok bool) {
	for i := len(key) - 1; i >= 0; i-- {
		if key[i] == '.' {
			return key[:i], key[i+1:], true
		}
	}
	return "", "", false
}

// modelOf: the bounded "model" label (catalog model codes, a few dozen), never a device id.
func modelOf(p DeviceProfile) string {
	if p.DeviceModel == "" {
		return "unknown"
	}
	if p.DeviceSubmodel != "" {
		return p.DeviceModel + "_" + p.DeviceSubmodel
	}
	return p.DeviceModel
}
