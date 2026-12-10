// services/input/lns (DECISIONS.md D31): ChirpStack's MQTT integration -> zc8, for every network
// server configured in apps/api (lns.servers with an mqtt_url) -- no hardcoded brokers or
// application ids. Replaces services/bridge/chirpstackv4.
//
//	up      registered device (lns.devices linked to the registry): decode with packages/go-parse to
//	        learn which sensor types it carried, keep it in lns.uplinks (the command engine checks
//	        downlinks against it), refresh last-seen/DR/signal, and -- forward_uplinks -- publish
//	        the raw event to JetStream ingest.{org}.{device} for services/parser.
//	        Unregistered devices are recorded but never forwarded (the old allow-list rule).
//	txack   downlink transmitted by a gateway        -> lns.downlinks status "sent"
//	ack     confirmed downlink acknowledged / not    -> "delivered" / "failed"
//	status  battery level + link margin             -> lns.devices
//
// Env: DATABASE_URL (apps/api's Postgres, owner role), SECRETS_KEY (to open the MQTT passwords
// apps/api encrypted), LNS_FORWARD (nats | none, see below), NATS_URL/NATS_CREDS (nats),
// LNS_SHARED_GROUP (MQTT shared subscription when running several replicas), LNS_PERSISTENT_SESSION
// (true in production: QoS 1 events queue on the broker across restarts), LNS_INSTANCE,
// LNS_REFRESH_SEC (how often server settings are re-read, default 30).
package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"log"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/nats-io/nats.go/jetstream"

	natsinfra "github.com/zc8-io/zc8/packages/go-infra/nats"
	"github.com/zc8-io/zc8/packages/go-infra/nats/obs"
	"github.com/zc8-io/zc8/packages/go-infra/secrets"
	lns "github.com/zc8-io/zc8/services/input/lns/internal"
)

// version: set at build time (-ldflags "-X main.version=..."); "dev" otherwise.
var version = "dev"

// fingerprint: changes when a certificate is renewed (the runner reconnects with the new one).
func fingerprint(pem string) string {
	h := sha256.Sum256([]byte(pem))
	return hex.EncodeToString(h[:8])
}

func main() {
	dbURL := os.Getenv("DATABASE_URL")
	if dbURL == "" {
		log.Fatal("DATABASE_URL is required")
	}
	box, err := secrets.FromEnv()
	if err != nil {
		log.Fatalf("secrets: %v", err)
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	pool, err := pgxpool.New(ctx, dbURL)
	if err != nil {
		log.Fatalf("postgres: %v", err)
	}
	defer pool.Close()
	store := lns.Store{Pool: pool}
	obs.Serve("lns", version)
	obs.Ready("postgres", func() error { return pool.Ping(context.Background()) })

	instance := envOr("LNS_INSTANCE", "0")
	refresh := time.Duration(envInt("LNS_REFRESH_SEC", 30)) * time.Second

	// LNS_FORWARD: where registered devices' uplinks go --
	//   nats  JetStream ingest.{org}.{device} (NATS_URL/NATS_CREDS, the "adapters" user): ChirpStack
	//         straight into the NATS pipeline (the default)
	//   none  record only
	var fwd lns.Forwarder
	var natsFwd *lns.NATSForwarder
	var natsIn *lns.NATSIn
	mode := os.Getenv("LNS_FORWARD")
	if mode == "" {
		mode = "nats"
	}
	if mode == "nats" {
		nc, err := natsinfra.Connect(natsinfra.ConfigFromEnv(), "lns", instance)
		if err != nil {
			log.Fatalf("[forward] nats: %v", err)
		}
		defer nc.Drain()
		js, err := jetstream.New(nc)
		if err != nil {
			log.Fatalf("[forward] jetstream: %v", err)
		}
		natsFwd = &lns.NATSForwarder{JS: js}
		fwd = natsFwd
		log.Printf("[forward] registered devices' uplinks -> NATS ingest.{org}.{device}")
		natsIn = &lns.NATSIn{JS: js, Store: store}
		// DJI aircraft over NATS's MQTT listener (D54): the Cloud API "cloud server" side.
		dji := &lns.DJIBridge{NC: nc, JS: js, Pool: pool}
		go func() {
			if err := dji.Run(ctx); err != nil {
				log.Printf("[dji] bridge: %v", err)
			}
		}()
	} else {
		log.Printf("[forward] LNS_FORWARD=%s: uplinks are recorded, not forwarded", mode)
	}

	stats := &lns.Stats{}
	runners := map[string]*lns.Runner{}
	// ThingPark connections over NATS's MQTT listener (D53): one durable consumer for all of them.
	if natsIn != nil {
		natsIn.Forward, natsIn.Stats = fwd, stats
		go natsIn.Run(ctx)
	}
	reconcile := func() {
		qctx, cancel := context.WithTimeout(ctx, 10*time.Second)
		defer cancel()
		servers, err := store.Servers(qctx)
		if err != nil {
			log.Printf("[lns] load servers: %v", err)
			return
		}
		seen := map[string]bool{}
		for _, s := range servers {
			pw := ""
			if s.MQTTPassword != "" {
				if pw, err = box.Open(s.MQTTPassword); err != nil {
					log.Printf("[lns] %s: can't decrypt the MQTT password (SECRETS_KEY mismatch?): %v", s.Name, err)
					continue
				}
			}
			base := lns.Runner{Server: s, Password: pw, Store: store, Forward: fwd, Group: os.Getenv("LNS_SHARED_GROUP"), Persistent: os.Getenv("LNS_PERSISTENT_SESSION") == "true", Stats: stats}
			// Certificate mode (D53): one TLS connection per application, with the certificate zc8
			// issued for it; an application without one yet waits for the next refresh.
			want := map[string]*lns.Runner{}
			if s.MQTTAuth == "certificates" {
				apps, err := store.AppCerts(qctx, s.ID)
				if err != nil {
					log.Printf("[lns] %s: load certificates: %v", s.Name, err)
					// Keep the connections already open; try again on the next refresh.
					for key := range runners {
						if strings.HasPrefix(key, s.ID+"/") {
							seen[key] = true
						}
					}
					continue
				}
				for _, a := range apps {
					key, err := box.Open(a.KeyEnc)
					if err != nil {
						log.Printf("[lns] %s/%s: can't decrypt the certificate key: %v", s.Name, a.Name, err)
						continue
					}
					cfg, err := lns.TLSFor(a.Cert, key, a.CA)
					if err != nil {
						log.Printf("[lns] %s/%s: certificate: %v", s.Name, a.Name, err)
						continue
					}
					r := base
					r.AppID, r.TLS, r.CertFP = a.ExternalID, cfg, fingerprint(a.Cert)
					want[s.ID+"/"+a.ExternalID] = &r
				}
			} else {
				r := base
				want[s.ID] = &r
			}
			for key, r := range want {
				seen[key] = true
				if old, ok := runners[key]; ok {
					if old.Fingerprint() == r.Fingerprint() {
						continue
					}
					log.Printf("[lns] %s: settings changed, reconnecting", key)
					old.Stop()
				}
				_ = r.Start(instance)
				runners[key] = r
			}
		}
		for id, r := range runners {
			if !seen[id] {
				log.Printf("[lns] %s: removed, disconnecting", r.Server.Name)
				r.Stop()
				delete(runners, id)
			}
		}
	}

	reconcile()
	tick := time.NewTicker(refresh)
	statsTick := time.NewTicker(time.Minute)
	defer tick.Stop()
	defer statsTick.Stop()
	log.Printf("[lns] running: %d server(s)", len(runners))
	for {
		select {
		case <-ctx.Done():
			for _, r := range runners {
				r.Stop()
			}
			log.Printf("[lns] stopped")
			return
		case <-tick.C:
			reconcile()
		case <-statsTick.C:
			log.Printf("[lns] up=%d forwarded=%d unregistered=%d unknown=%d txack=%d ack=%d status=%d errors=%d",
				stats.Up.Load(), stats.Forwarded.Load(), stats.Unregistered.Load(), stats.Unknown.Load(), stats.TxAcks.Load(), stats.Acks.Load(), stats.Status.Load(), stats.Errors.Load())
			if natsFwd != nil {
				log.Printf("[ingest] published=%d failed=%d skipped=%d", natsFwd.Published.Load(), natsFwd.Failed.Load(), natsFwd.Skipped.Load())
			}
		}
	}
}

func envOr(k, d string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return d
}

func envInt(k string, d int) int {
	if v, err := strconv.Atoi(os.Getenv(k)); err == nil && v > 0 {
		return v
	}
	return d
}
