package internal

import (
	"context"
	"log"
	"strings"
	"sync"
	"time"

	"github.com/nats-io/nats.go/jetstream"
)

// NATSIn reads network-server messages that arrived over NATS's own MQTT listener (DECISIONS.md
// D53): a ThingPark MQTT connection publishes lns/{org}/{server}/up/{DevEUI} with its zl1_ token
// (services/nats-auth lets it publish nothing else), the LNS stream stores lns.{org}.{server}.up.*,
// and this durable consumer "lns" (created by infra/nats/reference/03-streams.sh) hands each message
// to the same Runner.Process the broker path uses. Ack after processing; a failure is redelivered.
type NATSIn struct {
	JS      jetstream.JetStream
	Store   Store
	Forward Forwarder
	Stats   *Stats

	mu      sync.Mutex
	servers map[string]Server // subject token (32 hex) -> server
}

func hex32(uuid string) string { return strings.ReplaceAll(strings.ToLower(uuid), "-", "") }

func (n *NATSIn) refresh(ctx context.Context) {
	qctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	list, err := n.Store.NATSServers(qctx)
	if err != nil {
		log.Printf("[lns/nats] load servers: %v", err)
		return
	}
	m := make(map[string]Server, len(list))
	for _, s := range list {
		m[hex32(s.ID)] = s
	}
	n.mu.Lock()
	n.servers = m
	n.mu.Unlock()
}

func (n *NATSIn) server(token string) (Server, bool) {
	n.mu.Lock()
	defer n.mu.Unlock()
	s, ok := n.servers[token]
	return s, ok
}

// Run blocks until ctx ends, retrying while the stream/consumer doesn't exist yet.
func (n *NATSIn) Run(ctx context.Context) {
	n.refresh(ctx)
	go func() {
		t := time.NewTicker(30 * time.Second)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
				n.refresh(ctx)
			}
		}
	}()
	for ctx.Err() == nil {
		cons, err := n.JS.Consumer(ctx, "LNS", "lns")
		if err != nil {
			log.Printf("[lns/nats] consumer LNS/lns not available (%v); retrying in 30 s", err)
			select {
			case <-ctx.Done():
				return
			case <-time.After(30 * time.Second):
			}
			continue
		}
		iter, err := cons.Messages()
		if err != nil {
			log.Printf("[lns/nats] messages: %v", err)
			time.Sleep(5 * time.Second)
			continue
		}
		log.Printf("[lns/nats] reading LNS/lns (network servers over NATS MQTT)")
		go func() { <-ctx.Done(); iter.Stop() }()
		for {
			msg, err := iter.Next()
			if err != nil {
				break
			}
			n.handle(msg)
		}
	}
}

func (n *NATSIn) handle(msg jetstream.Msg) {
	// lns.{org}.{server}.up.{deveui}
	parts := strings.Split(msg.Subject(), ".")
	if len(parts) != 5 || parts[3] != "up" {
		_ = msg.Term()
		return
	}
	s, ok := n.server(parts[2])
	if !ok {
		// A connection created since the last refresh: look again once before giving up.
		n.refresh(context.Background())
		s, ok = n.server(parts[2])
	}
	// nats-auth already confines a connection to its own org/server; check anyway.
	if !ok || hex32(s.OrgID) != parts[1] {
		log.Printf("[lns/nats] dropping %s: no such ThingPark connection in that org", msg.Subject())
		_ = msg.Term()
		return
	}
	r := &Runner{Server: s, Store: n.Store, Forward: n.Forward, Stats: n.Stats}
	r.Process(msg.Subject(), msg.Data())
	_ = msg.Ack()
}
