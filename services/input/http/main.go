// http is the HTTP input adapter: POST /api/ingest/{org}/{device} publishes the request body
// to JetStream ingest.{org}.{device} and only answers the client after the JetStream ack
// (apps/docs/src/content/docs/engineering/nats-design.md §1: "Adapters wait for the JetStream ack and only then acknowledge
// upstream"). A client must send a stable Nats-Msg-Id header on every retry of the same
// batch -- the INGEST stream's 2-minute dedup window makes a retry safe exactly because the
// id stays the same.
//
// Auth: every request carries the device's own token, `Authorization: Bearer zd1_{device}_{secret}`
// (apps/docs/src/content/docs/engineering/nats-design.md §6), verified against apps/api's device_credentials through
// packages/go-infra/postgres (cached 60s). The token's device must be the URL's {device} and its
// org the URL's {org} -- a device can only ever publish as itself. Requires DATABASE_URL; the
// adapter refuses to start without it rather than accept anonymous ingest.
package main

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/nats-io/nats.go/jetstream"

	infranats "github.com/zc8-io/zc8/packages/go-infra/nats"
	"github.com/zc8-io/zc8/packages/go-infra/nats/obs"
	pgdir "github.com/zc8-io/zc8/packages/go-infra/postgres"
	proto "github.com/zc8-io/zc8/packages/go-proto"
)

const maxBodyBytes = 1 << 20 // 1MiB, matching INGEST's own msg size limit (apps/docs/src/content/docs/engineering/nats-design.md §3)

// version: set at build time (-ldflags "-X main.version=..."); "dev" otherwise.
var version = "dev"

func main() {
	instance := mustEnv("ADAPTER_INSTANCE")
	addr := getenv("HTTP_ADDR", ":8080")

	nc, err := infranats.Connect(infranats.ConfigFromEnv(), "adapters", instance)
	must(err, "nats connect")
	defer nc.Close()
	obs.Serve("http-adapter", version)
	obs.WatchNATS(nc)

	js, err := jetstream.New(nc)
	must(err, "jetstream")

	pg, err := pgdir.Connect(context.Background(), mustEnv("DATABASE_URL"))
	must(err, "postgres")
	defer pg.Close()

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	// No startup "does stream INGEST exist" check here (unlike services/parser's js.Stream
	// call): the "adapters" user has no $JS.API permission at all (apps/docs/src/content/docs/engineering/nats-design.md §4 --
	// confirmed empirically, see apps/docs/src/content/docs/engineering/nats-changes.md), not even the read-only STREAM.INFO a
	// existence check needs. A missing stream surfaces at request time instead: js.Publish
	// below fails the same way NATS-down does, which the client already retries on 503.

	mux := http.NewServeMux()
	mux.HandleFunc("POST /api/ingest/{org}/{device}", ingestHandler(js, pg))
	mux.HandleFunc("GET /healthz", healthHandler(nc))

	srv := &http.Server{Addr: addr, Handler: mux}
	go heartbeat(ctx, nc, instance)

	go func() {
		log.Printf("http adapter %s listening on %s", instance, addr)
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

// authorizeDevice checks "Bearer zd1_{device}_{secret}" against the stored SHA-256 and that the
// token's device/org match the URL. Every failure is the same 401 (no oracle for which part failed).
func authorizeDevice(pg *pgdir.Directory, header, org, device string) (bool, error) {
	token, ok := strings.CutPrefix(header, "Bearer ")
	if !ok || !strings.HasPrefix(token, "zd1_") {
		return false, nil
	}
	parts := strings.SplitN(token, "_", 3)
	if len(parts) != 3 || parts[1] != device {
		return false, nil
	}
	cred, found, err := pg.DeviceSecret(device)
	if err != nil || !found || !cred.Active || cred.Org != org {
		return false, err
	}
	digest := sha256.Sum256([]byte(parts[2]))
	return hmac.Equal([]byte(hex.EncodeToString(digest[:])), []byte(cred.SecretSHA256)), nil
}

func ingestHandler(js jetstream.JetStream, pg *pgdir.Directory) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		org := r.PathValue("org")
		device := r.PathValue("device")
		ok, err := authorizeDevice(pg, r.Header.Get("Authorization"), org, device)
		if err != nil {
			log.Printf("http adapter: device lookup failed: %v", err)
			http.Error(w, "identity lookup unavailable, retry", http.StatusServiceUnavailable)
			return
		}
		if !ok {
			http.Error(w, "missing or invalid device token (Authorization: Bearer zd1_{device}_{secret})", http.StatusUnauthorized)
			return
		}
		msgID := r.Header.Get("Nats-Msg-Id")
		if msgID == "" {
			http.Error(w, "Nats-Msg-Id header is required (stable per retry, for dedup)", http.StatusBadRequest)
			return
		}

		body, err := io.ReadAll(io.LimitReader(r.Body, maxBodyBytes+1))
		if err != nil {
			http.Error(w, "failed to read body", http.StatusBadRequest)
			return
		}
		if len(body) > maxBodyBytes {
			http.Error(w, "body exceeds 1MiB", http.StatusRequestEntityTooLarge)
			return
		}

		env := proto.IngestEnvelope{
			EventID: msgID, Org: org, Device: device, Provider: "http", Raw: body, Timestamp: time.Now(),
		}
		raw, err := json.Marshal(env)
		if err != nil {
			http.Error(w, "failed to encode envelope", http.StatusInternalServerError)
			return
		}

		pubCtx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
		defer cancel()
		subject := "ingest." + org + "." + device
		if _, err := js.Publish(pubCtx, subject, raw, jetstream.WithMsgID(msgID)); err != nil {
			log.Printf("http adapter: publish %s failed, client should retry: %v", subject, err)
			http.Error(w, "upstream unavailable, retry", http.StatusServiceUnavailable)
			return
		}

		w.WriteHeader(http.StatusCreated)
	}
}

func healthHandler(nc interface{ IsConnected() bool }) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !nc.IsConnected() {
			http.Error(w, "nats disconnected", http.StatusServiceUnavailable)
			return
		}
		w.WriteHeader(http.StatusOK)
	}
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
				log.Printf("http adapter: heartbeat failed: %v", err)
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
