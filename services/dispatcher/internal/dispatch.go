// Dispatcher core: durable pull consumer "dispatcher" on COMMANDS, forwarded as a core
// request to cmd.{org}.{device}, acked on CommandAck. No responders (device offline) or a
// timeout Naks with a 30s delay (apps/docs/src/content/docs/engineering/nats-design.md §8) -- and separately, an evt.{org}.
// {device}.online triggers an immediate courtesy retry of whichever command is currently
// backed off for that device, without waiting for the 30s Nak delay to expire.
//
// TTL isn't handled here at all: the COMMANDS stream's per-message TTL (set by the API via
// the Nats-TTL header at publish time, per §2's subject table) is a server-side JetStream
// feature -- an expired command is deleted from the stream before this consumer ever sees it,
// which is exactly "an expired one is never delivered" without the dispatcher doing anything.
package internal

import (
	"context"
	"encoding/json"
	"fmt"
	"github.com/zc8-io/zc8/packages/go-infra/nats/obs"
	"log"
	"sync"
	"time"

	"github.com/nats-io/nats.go"
	"github.com/nats-io/nats.go/jetstream"

	proto "github.com/zc8-io/zc8/packages/go-proto"
)

const requestTimeout = 5 * time.Second
const nakDelay = 30 * time.Second

// Recorder writes a command's outcome back to apps/api's public.commands (optional: nil = log
// only). Without it the API never learned whether a NATS device acked (DECISIONS.md D33).
type Recorder interface {
	Record(commandID, status, errText string)
}

type Dispatcher struct {
	NC       *nats.Conn
	Recorder Recorder

	mu      sync.Mutex
	pending map[string]proto.CommandEnvelope // "org.device" -> the one command currently backed off for that device
}

func New(nc *nats.Conn) *Dispatcher {
	return &Dispatcher{NC: nc, pending: map[string]proto.CommandEnvelope{}}
}

// Run consumes until ctx is canceled.
func (d *Dispatcher) Run(ctx context.Context, cons jetstream.Consumer) error {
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
		d.deliver(msg)
	}
}

// OnDeviceOnline best-effort retries whichever command is currently backed off for
// org.device, if any. This never touches JetStream ack state (it doesn't hold the original
// jetstream.Msg, deliberately -- a Msg can only be acked or nak'd once per delivery, and it
// was already Nak'd by deliver() below when it first went into pending; a second ack/nak
// call on that same delivery is rejected by the server, found the hard way testing this with
// tools/device-sim). If this courtesy request succeeds, the device got the command sooner;
// either way the message stays nak'd and the main consume loop's own redelivery -- a fresh
// jetstream.Msg instance -- is still what performs the actual Ack once the device is
// reachable, so the command's delivery is never lost even if this courtesy attempt is itself
// dropped (e.g. the device raced back offline again).
func (d *Dispatcher) OnDeviceOnline(org, device string) {
	key := org + "." + device
	d.mu.Lock()
	env, ok := d.pending[key]
	d.mu.Unlock()
	if !ok {
		return
	}
	log.Printf("dispatcher: %s came online, courtesy-retrying command %s ahead of its scheduled redelivery", key, env.CommandID)
	raw, err := json.Marshal(env)
	if err != nil {
		return
	}
	if _, err := d.NC.Request(fmt.Sprintf("cmd.%s.%s", env.Org, env.Device), raw, requestTimeout); err != nil {
		log.Printf("dispatcher: %s courtesy retry for %s still failed (%v); its scheduled redelivery will keep trying", key, env.CommandID, err)
	}
}

func (d *Dispatcher) deliver(msg jetstream.Msg) {
	var env proto.CommandEnvelope
	if err := json.Unmarshal(msg.Data(), &env); err != nil {
		log.Printf("dispatcher: dropping malformed command: %v", err)
		_ = msg.Term()
		return
	}
	key := env.Org + "." + env.Device

	reply, err := d.NC.Request(fmt.Sprintf("cmd.%s.%s", env.Org, env.Device), msg.Data(), requestTimeout)
	if err != nil {
		log.Printf("dispatcher: %s offline for command %s (%v), will retry in %s or on evt online", key, env.CommandID, err, nakDelay)
		d.record(env.CommandID, "dispatched", "device offline, retrying: "+err.Error())
		d.mu.Lock()
		d.pending[key] = env
		d.mu.Unlock()
		if err := msg.NakWithDelay(nakDelay); err != nil {
			log.Printf("dispatcher: nak failed: %v", err)
		}
		return
	}

	var ack proto.CommandAck
	if err := json.Unmarshal(reply.Data, &ack); err != nil {
		log.Printf("dispatcher: malformed CommandAck for %s: %v", env.CommandID, err)
		d.record(env.CommandID, "failed", "malformed reply from the device")
		_ = msg.Term()
		return
	}
	log.Printf("dispatcher: %s acked command %s (ok=%v)", key, env.CommandID, ack.OK)
	if ack.OK {
		d.record(env.CommandID, "acked", "")
	} else {
		d.record(env.CommandID, "failed", ack.Error)
	}
	d.mu.Lock()
	delete(d.pending, key) // this delivery is done; a stale OnDeviceOnline courtesy retry for it would be a no-op anyway
	d.mu.Unlock()
	if err := msg.Ack(); err != nil {
		log.Printf("dispatcher: ack failed: %v", err)
	}
}

// Metrics (DECISIONS.md D52): one count per command status written.
var mCommands = obs.NewCounter("zc8_dispatcher_commands_total", "Command delivery outcomes (dispatched = device offline, retrying).", "status")

func (d *Dispatcher) record(commandID, status, errText string) {
	mCommands.Inc(status)
	if d.Recorder != nil && commandID != "" {
		d.Recorder.Record(commandID, status, errText)
	}
}
