// services/output/push (DECISIONS.md D48): data leaving zc8 to platforms it doesn't own -- every
// output.http-push (webhooks) and output.mqtt (an external broker) service configured in the admin
// console (Administration > Integrations), routed by integration profiles like output.influxdb3.
// Open protocols, the customer's own endpoints: nobody is locked in.
//
// Env: OUTPUT_INSTANCE, DATABASE_URL, SECRETS_KEY, NATS_URL, NATS_CREDS (outputs user, discovery),
// NATS_SENTINEL_CREDS (each service then connects as itself), PUSH_TYPES (default
// "output.http-push,output.mqtt"), DISCOVERY_INTERVAL (30s).
package main

import (
	"context"
	"log"
	"os"
	"os/signal"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	infranats "github.com/zc8-io/zc8/packages/go-infra/nats"
	"github.com/zc8-io/zc8/packages/go-infra/nats/obs"
	"github.com/zc8-io/zc8/packages/go-infra/secrets"
	integration "github.com/zc8-io/zc8/packages/go-integration"
	"github.com/zc8-io/zc8/services/output/push/internal"
)

// version: set at build time (-ldflags "-X main.version=..."); "dev" otherwise.
var version = "dev"

func main() {
	instance := mustEnv("OUTPUT_INSTANCE")
	interval, err := time.ParseDuration(getenv("DISCOVERY_INTERVAL", "30s"))
	must(err, "DISCOVERY_INTERVAL")
	box, err := secrets.FromEnv()
	must(err, "secrets")
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	pool, err := pgxpool.New(ctx, mustEnv("DATABASE_URL"))
	must(err, "postgres")
	defer pool.Close()
	must(pool.Ping(ctx), "postgres ping")
	obs.Serve("push", version)
	obs.Ready("postgres", func() error { return pool.Ping(context.Background()) })

	deps := internal.Deps{
		NATS: infranats.Config{URL: os.Getenv("NATS_URL"), Creds: mustEnv("NATS_SENTINEL_CREDS"), CA: os.Getenv("NATS_CA"), TLSFirst: os.Getenv("NATS_TLS_FIRST") == "true"},
		Pool: pool,
		Box:  box,
	}
	sinks := map[string]func(integration.Entry, *secrets.Box) (internal.Sink, error){
		"output.http-push": internal.NewHTTPSink,
		"output.mqtt":      internal.NewMQTTSink,
	}
	var wg sync.WaitGroup
	for _, typ := range strings.Split(getenv("PUSH_TYPES", "output.http-push,output.mqtt"), ",") {
		typ = strings.TrimSpace(typ)
		newSink, ok := sinks[typ]
		if !ok {
			log.Fatalf("PUSH_TYPES: unknown %q", typ)
		}
		kind := strings.TrimPrefix(typ, "output.")
		mgr := &integration.Manager{Pool: pool, ServiceType: typ, Factory: internal.NewFactory(kind, deps, newSink), DiscoveryInterval: interval}
		wg.Add(1)
		go func() {
			defer wg.Done()
			if err := mgr.Run(ctx); err != nil {
				log.Printf("%s manager: %v", typ, err)
			}
		}()
		log.Printf("push %s: managing %s services (discovery every %s)", instance, typ, interval)
	}
	wg.Wait()
}

func getenv(k, d string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return d
}

func mustEnv(k string) string {
	v := os.Getenv(k)
	if v == "" {
		log.Fatalf("%s is required", k)
	}
	return v
}

func must(err error, what string) {
	if err != nil {
		log.Fatalf("%s: %v", what, err)
	}
}
