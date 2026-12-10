// parser: durable pull consumer "parser" on JetStream INGEST, decodes each device's binary
// payload once (packages/go-parse), and publishes DATA/rt/pub/LAST/GAPS/evt. See
// apps/docs/src/content/docs/engineering/nats-design.md §3, §8. Device profiles come from Postgres (DATABASE_URL) or, without one,
// the DEVICE_PROFILES stub file -- see internal/devices.go.
package main

import (
	"context"
	"log"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/nats-io/nats.go/jetstream"

	infranats "github.com/zc8-io/zc8/packages/go-infra/nats"
	"github.com/zc8-io/zc8/packages/go-infra/nats/obs"
	pgdir "github.com/zc8-io/zc8/packages/go-infra/postgres"
	"github.com/zc8-io/zc8/services/parser/internal"
)

// version: set at build time (-ldflags "-X main.version=..."); "dev" otherwise.
var version = "dev"

func main() {
	instance := mustEnv("PARSER_INSTANCE")

	nc, err := infranats.Connect(infranats.ConfigFromEnv(), "parser", instance)
	must(err, "nats connect")
	defer nc.Close()
	obs.Serve("parser", version)
	obs.WatchNATS(nc)

	js, err := jetstream.New(nc)
	must(err, "jetstream")

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	cons, err := internal.BindConsumer(ctx, js)
	must(err, "bind consumer")

	gaps, err := js.KeyValue(ctx, "GAPS")
	must(err, "bind KV GAPS")
	last, err := js.KeyValue(ctx, "LAST")
	must(err, "bind KV LAST")

	var profiles internal.DeviceProfiles
	var bindings func(string) ([]pgdir.PublicBinding, error) // pub.* fan-out index (D11); nil = off
	if dbURL := os.Getenv("DATABASE_URL"); dbURL != "" {
		pg, err := pgdir.Connect(ctx, dbURL)
		must(err, "postgres")
		defer pg.Close()
		profiles = internal.PostgresDeviceProfiles{Dir: pg}
		bindings = pg.PublicBindings
		log.Println("device profiles: postgres")
	} else {
		profiles = internal.NewStubDeviceProfiles(mustEnv("DEVICE_PROFILES"))
		log.Println("device profiles: DEVICE_PROFILES file")
	}

	p := &internal.Parser{
		JS:       js,
		Profiles: profiles,
		Pub:      &internal.Publisher{NC: nc, JS: js, Gaps: gaps, Last: last, Bindings: bindings},
	}

	go heartbeat(ctx, p.Pub, instance)

	log.Printf("parser %s ready", instance)
	errCh := make(chan error, 1)
	go func() { errCh <- p.Run(ctx, cons) }()

	select {
	case <-ctx.Done():
	case err := <-errCh:
		if err != nil {
			log.Printf("parser: run: %v", err)
		}
	}

	log.Println("draining...")
	_ = nc.Drain()
	time.Sleep(200 * time.Millisecond)
}

func heartbeat(ctx context.Context, pub *internal.Publisher, instance string) {
	ticker := time.NewTicker(10 * time.Second)
	defer ticker.Stop()
	var lastPublic int64
	for i := 1; ; i++ {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if err := pub.Heartbeat("parser", instance); err != nil {
				log.Printf("parser: heartbeat failed: %v", err)
			}
			if n := pub.PublicSent(); i%6 == 0 && n != lastPublic { // once a minute, only when it moved
				log.Printf("parser: public dashboard points published: %d (+%d)", n, n-lastPublic)
				lastPublic = n
			}
		}
	}
}

func mustEnv(name string) string {
	v := os.Getenv(name)
	if v == "" {
		log.Fatalf("%s is required", name)
	}
	return v
}

func must(err error, what string) {
	if err != nil {
		log.Fatalf("%s: %v", what, err)
	}
}
