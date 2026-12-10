// dispatcher is the commands pipeline (apps/docs/src/content/docs/engineering/nats-design.md §8): durable pull consumer
// "dispatcher" on stream COMMANDS, forwarded as a core request to cmd.{org}.{device}, acked
// on CommandAck; no responders/timeout Naks 30s and retries immediately on evt…online.
package main

import (
	"context"
	"encoding/json"
	"github.com/jackc/pgx/v5/pgxpool"
	"log"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/nats-io/nats.go"
	"github.com/nats-io/nats.go/jetstream"

	infranats "github.com/zc8-io/zc8/packages/go-infra/nats"
	"github.com/zc8-io/zc8/packages/go-infra/nats/obs"
	proto "github.com/zc8-io/zc8/packages/go-proto"
	"github.com/zc8-io/zc8/services/dispatcher/internal"
)

// version: set at build time (-ldflags "-X main.version=..."); "dev" otherwise.
var version = "dev"

func main() {
	instance := mustEnv("DISPATCHER_INSTANCE")

	nc, err := infranats.Connect(infranats.ConfigFromEnv(), "dispatcher", instance)
	must(err, "nats connect")
	defer nc.Close()
	obs.Serve("dispatcher", version)
	obs.WatchNATS(nc)

	js, err := jetstream.New(nc)
	must(err, "jetstream")

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	if _, err := js.Stream(ctx, "COMMANDS"); err != nil {
		log.Fatalf("stream COMMANDS not found -- it must already exist (created by infra/nats/reference/03-streams.sh): %v", err)
	}
	cons, err := js.CreateOrUpdateConsumer(ctx, "COMMANDS", jetstream.ConsumerConfig{
		Durable:       "dispatcher",
		AckPolicy:     jetstream.AckExplicitPolicy,
		AckWait:       35 * time.Second, // comfortably longer than the 5s request timeout in internal/dispatch.go
		MaxAckPending: 512,
	})
	must(err, "bind consumer \"dispatcher\" on stream COMMANDS")

	d := internal.New(nc)
	// DATABASE_URL (optional): record each command's outcome in apps/api's public.commands.
	if url := os.Getenv("DATABASE_URL"); url != "" {
		pool, err := pgxpool.New(ctx, url)
		must(err, "postgres")
		defer pool.Close()
		d.Recorder = pgRecorder{pool}
		log.Printf("dispatcher: recording command outcomes in public.commands")
	}

	evtSub, err := nc.Subscribe("evt.>", func(msg *nats.Msg) {
		var ev proto.EvtMessage
		if err := json.Unmarshal(msg.Data, &ev); err != nil {
			return
		}
		if ev.Event == "online" {
			d.OnDeviceOnline(ev.Org, ev.Device)
		}
	})
	must(err, "subscribe evt.>")
	defer evtSub.Unsubscribe()

	go heartbeat(ctx, nc, instance)

	log.Printf("dispatcher %s ready", instance)
	errCh := make(chan error, 1)
	go func() { errCh <- d.Run(ctx, cons) }()

	select {
	case <-ctx.Done():
	case err := <-errCh:
		if err != nil {
			log.Printf("dispatcher: run: %v", err)
		}
	}

	log.Println("draining...")
	_ = nc.Drain()
	time.Sleep(200 * time.Millisecond)
}

func heartbeat(ctx context.Context, nc *nats.Conn, instance string) {
	ticker := time.NewTicker(10 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			_ = nc.Publish("svc.dispatcher."+instance, []byte(`{"status":"up"}`))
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

type pgRecorder struct{ pool *pgxpool.Pool }

func (r pgRecorder) Record(commandID, status, errText string) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	var errVal any
	if errText != "" {
		errVal = errText
	}
	// acked/failed are final; "dispatched" (offline, retrying) only counts the attempt.
	_, err := r.pool.Exec(ctx, `update public.commands set status = case when $2 = 'dispatched' and status in ('acked','failed') then status else $2 end,
		error = $3, attempts = attempts + 1, acked_at = case when $2 = 'acked' then now() else acked_at end where id::text = $1`, commandID, status, errVal)
	if err != nil {
		log.Printf("dispatcher: record %s: %v", commandID, err)
	}
}
