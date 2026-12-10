// upload is the SD-card backfill input (apps/docs/src/content/docs/engineering/nats-design.md §7): POST /api/ingest/upload
// stores a chunk in S3/MinIO, answers 201 (or 200 if that chunk was already stored) only
// after the store succeeds, and a background worker republishes each of its records to
// ingest.{org}.{device} with Zc8-Backfill: true, throttled, deleting the chunk once done.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"syscall"
	"time"

	"github.com/nats-io/nats.go/jetstream"
	"golang.org/x/time/rate"

	infranats "github.com/zc8-io/zc8/packages/go-infra/nats"
	"github.com/zc8-io/zc8/packages/go-infra/nats/obs"
	pgdir "github.com/zc8-io/zc8/packages/go-infra/postgres"
	proto "github.com/zc8-io/zc8/packages/go-proto"
	"github.com/zc8-io/zc8/services/input/upload/internal"
)

const maxChunkBytes = 5 << 20 // 5MB per apps/docs/src/content/docs/engineering/nats-design.md §7

// version: set at build time (-ldflags "-X main.version=..."); "dev" otherwise.
var version = "dev"

func main() {
	instance := mustEnv("ADAPTER_INSTANCE")
	addr := getenv("HTTP_ADDR", ":8081")
	throttle, err := strconv.Atoi(getenv("UPLOAD_THROTTLE_RATE", "500"))
	must(err, "invalid UPLOAD_THROTTLE_RATE")

	nc, err := infranats.Connect(infranats.ConfigFromEnv(), "adapters", instance)
	must(err, "nats connect")
	defer nc.Close()
	obs.Serve("upload", version)
	obs.WatchNATS(nc)

	js, err := jetstream.New(nc)
	must(err, "jetstream")

	storage, err := internal.NewStorage(
		mustEnv("S3_ENDPOINT"), mustEnv("S3_ACCESS_KEY"), mustEnv("S3_SECRET_KEY"),
		getenv("S3_BUCKET", "uploads"), getenv("S3_USE_SSL", "false") == "true",
	)
	must(err, "storage")

	// Device tokens verified against Postgres when DATABASE_URL is set, else STUB_IDENTITIES.
	var devices *internal.Devices
	if dbURL := os.Getenv("DATABASE_URL"); dbURL != "" {
		pg, err := pgdir.Connect(context.Background(), dbURL)
		if err != nil {
			log.Fatalf("postgres: %v", err)
		}
		defer pg.Close()
		devices = internal.NewPostgresDevices(pg)
		log.Println("device identities: postgres")
	} else {
		devices = internal.NewDevices(mustEnv("STUB_IDENTITIES"))
		log.Println("device identities: STUB_IDENTITIES file")
	}
	worker := &internal.Worker{JS: js, Storage: storage, Limiter: rate.NewLimiter(rate.Limit(throttle), throttle)}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	jobs := make(chan chunkJob, 64)
	go processJobs(ctx, worker, jobs)
	recoverPending(ctx, storage, jobs)

	mux := http.NewServeMux()
	mux.HandleFunc("POST /api/ingest/upload", uploadHandler(devices, storage, jobs))
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		if !nc.IsConnected() {
			http.Error(w, "nats disconnected", http.StatusServiceUnavailable)
			return
		}
		w.WriteHeader(http.StatusOK)
	})

	srv := &http.Server{Addr: addr, Handler: mux}
	go heartbeat(ctx, nc, instance)

	go func() {
		log.Printf("upload adapter %s listening on %s", instance, addr)
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Fatalf("listen: %v", err)
		}
	}()

	<-ctx.Done()
	log.Println("draining...")
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = srv.Shutdown(shutdownCtx)
	_ = nc.Drain()
	time.Sleep(200 * time.Millisecond)
}

type chunkJob struct {
	key, org, device string
}

func uploadHandler(devices *internal.Devices, storage *internal.Storage, jobs chan<- chunkJob) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		token, ok := bearerToken(r)
		if !ok {
			http.Error(w, "missing Authorization: Bearer zd1_... header", http.StatusUnauthorized)
			return
		}
		device, org, err := devices.Verify(token)
		if err != nil {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}

		idempotencyKey := r.Header.Get("Idempotency-Key")
		if idempotencyKey == "" {
			http.Error(w, "Idempotency-Key header is required ({device}-{firstSeq}-{lastSeq})", http.StatusBadRequest)
			return
		}
		firstSeq, lastSeq, err := internal.ParseIdempotencyKey(idempotencyKey, device)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}

		body, err := io.ReadAll(io.LimitReader(r.Body, maxChunkBytes+1))
		if err != nil {
			http.Error(w, "failed to read body", http.StatusBadRequest)
			return
		}
		if len(body) > maxChunkBytes {
			http.Error(w, "chunk exceeds 5MB", http.StatusRequestEntityTooLarge)
			return
		}

		key := fmt.Sprintf("%s/%s/%d-%d", org, device, firstSeq, lastSeq)
		created, err := storage.PutIfAbsent(r.Context(), key, body)
		if err != nil {
			log.Printf("upload: store %s failed, client should retry: %v", key, err)
			http.Error(w, "upstream unavailable, retry", http.StatusServiceUnavailable)
			return
		}

		if created {
			select {
			case jobs <- chunkJob{key: key, org: org, device: device}:
			default:
				log.Printf("upload: job queue full, chunk %s will be picked up by startup recovery on next restart", key)
			}
			w.WriteHeader(http.StatusCreated)
		} else {
			w.WriteHeader(http.StatusOK)
		}
	}
}

func processJobs(ctx context.Context, worker *internal.Worker, jobs <-chan chunkJob) {
	for {
		select {
		case <-ctx.Done():
			return
		case job := <-jobs:
			if err := worker.ProcessChunk(ctx, job.key, job.org, job.device); err != nil {
				log.Printf("upload: process chunk %s failed (will retry on next restart's recovery scan): %v", job.key, err)
			}
		}
	}
}

// recoverPending enqueues every chunk still sitting in storage at startup -- a chunk a prior
// instance stored but crashed before republishing is picked up here instead of lost.
func recoverPending(ctx context.Context, storage *internal.Storage, jobs chan<- chunkJob) {
	keys, err := storage.PendingKeys(ctx)
	if err != nil {
		log.Printf("upload: list pending chunks failed: %v", err)
		return
	}
	for _, key := range keys {
		org, device, ok := internal.ParseKey(key)
		if !ok {
			log.Printf("upload: skipping unparseable pending key %q", key)
			continue
		}
		jobs <- chunkJob{key: key, org: org, device: device}
	}
	if len(keys) > 0 {
		log.Printf("upload: recovered %d pending chunk(s) from a prior run", len(keys))
	}
}

func bearerToken(r *http.Request) (string, bool) {
	const prefix = "Bearer "
	h := r.Header.Get("Authorization")
	if len(h) <= len(prefix) || h[:len(prefix)] != prefix {
		return "", false
	}
	return h[len(prefix):], true
}

func heartbeat(ctx context.Context, nc interface{ Publish(string, []byte) error }, instance string) {
	ticker := time.NewTicker(10 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			ev := proto.ServiceEvent{User: "adapters", Instance: instance, Status: "up", Timestamp: time.Now()}
			raw, err := json.Marshal(ev)
			if err != nil {
				continue
			}
			if err := nc.Publish("svc.adapters."+instance, raw); err != nil {
				log.Printf("upload: heartbeat failed: %v", err)
			}
		}
	}
}

func getenv(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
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
