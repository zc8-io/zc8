// data-influxdb3: runs every active output.influxdb3 service defined in apps/api's transport
// tables (apps/docs/src/content/docs/engineering/decisions.md D2) -- one adapter per service row, each with its own
// InfluxDB credentials/database, its own durable DATA consumer filtered to the data its
// integration profiles route to it (D1), and its own worker pool. Services are (re)discovered
// every DISCOVERY_INTERVAL (default 30s); edits restart the affected adapter only.
//
// Env: OUTPUT_INSTANCE, NATS_* (packages/go-infra/nats; NATS_CREDS = the "outputs" user, used only
// for discovery-level work: stream check, heartbeat, legacy cleanup), NATS_SENTINEL_CREDS (each
// adapter connects through the auth callout as its own service identity -- D1), DATABASE_URL
// (apps/api's database), SECRETS_KEY (decrypts service tokens/secrets), DISCOVERY_INTERVAL. The old INFLUXDB_HOST/TOKEN/
// DATABASE env configuration is gone: the IMT InfluxDB is the seeded "InfluxDB IMT (escrita)"
// service (apps/api/scripts/seed-transport.ts).
package main

import (
	"context"
	"log"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/nats-io/nats.go/jetstream"

	infranats "github.com/zc8-io/zc8/packages/go-infra/nats"
	"github.com/zc8-io/zc8/packages/go-infra/nats/obs"
	"github.com/zc8-io/zc8/packages/go-infra/secrets"
	integration "github.com/zc8-io/zc8/packages/go-integration"
	"github.com/zc8-io/zc8/services/output/data-influxdb3/internal"
)

// version: set at build time (-ldflags "-X main.version=..."); "dev" otherwise.
var version = "dev"

func main() {
	instance := mustEnv("OUTPUT_INSTANCE")
	interval, err := time.ParseDuration(getenv("DISCOVERY_INTERVAL", "30s"))
	must(err, "invalid DISCOVERY_INTERVAL")

	box, err := secrets.FromEnv()
	must(err, "secrets")

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	pool, err := pgxpool.New(ctx, mustEnv("DATABASE_URL"))
	must(err, "postgres")
	defer pool.Close()
	must(pool.Ping(ctx), "postgres ping")

	nc, err := infranats.Connect(infranats.ConfigFromEnv(), "outputs", instance)
	must(err, "nats connect")
	defer nc.Close()
	obs.Serve("data-influxdb3", version)
	obs.WatchNATS(nc)

	js, err := jetstream.New(nc)
	must(err, "jetstream")
	if _, err := js.Stream(ctx, "DATA"); err != nil {
		log.Fatalf("stream DATA not found -- it must already exist (created by infra/nats/reference/03-streams.sh): %v", err)
	}

	// One-time cleanup: the shared consumer the pre-transport version used. Left in place it would
	// keep accumulating unacked DATA forever. Not-found is the normal case after the first run.
	if err := js.DeleteConsumer(ctx, "DATA", "out-influxdb3"); err == nil {
		log.Println(`removed legacy consumer "out-influxdb3" (replaced by one consumer per output service)`)
	}

	go heartbeat(ctx, nc, instance)

	mgr := &integration.Manager{
		Pool:        pool,
		ServiceType: "output.influxdb3",
		Factory: internal.NewFactory(internal.Deps{
			NATS: infranats.Config{URL: os.Getenv("NATS_URL"), Creds: mustEnv("NATS_SENTINEL_CREDS"), CA: os.Getenv("NATS_CA"), TLSFirst: os.Getenv("NATS_TLS_FIRST") == "true"},
			Pool: pool,
			Box:  box,
		}),
		DiscoveryInterval: interval,
	}
	log.Printf("data-influxdb3 %s: managing output.influxdb3 services (discovery every %s)", instance, interval)
	if err := mgr.Run(ctx); err != nil {
		log.Printf("manager: %v", err)
	}

	log.Println("draining...")
	_ = nc.Drain()
	time.Sleep(200 * time.Millisecond)
}

func heartbeat(ctx context.Context, nc interface{ Publish(string, []byte) error }, instance string) {
	ticker := time.NewTicker(10 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			_ = nc.Publish("svc.outputs."+instance, []byte(`{"status":"up"}`))
		}
	}
}

func getenv(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

func mustEnv(key string) string {
	v := os.Getenv(key)
	if v == "" {
		log.Fatalf("%s is required", key)
	}
	return v
}

func must(err error, what string) {
	if err != nil {
		log.Fatalf("%s: %v", what, err)
	}
}
