// Package nats is the one helper apps/docs/src/content/docs/engineering/nats-design.md §5 asks every Go service to share instead
// of building its own connection options: creds, root CAs, TLS-first, reconnect-with-jitter,
// per-instance naming, and a drain-on-signal helper. services/nats-auth predates this package
// (built in Phase 2, before Phase 3 needed a second NATS-connecting service) and still inlines
// its own nats.Connect call; it's an intentional, narrow exception documented in
// apps/docs/src/content/docs/engineering/nats-changes.md rather than churned here mid-phase.
package nats

import (
	"math/rand"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/nats-io/nats.go"
)

// Config is read from the env vars apps/docs/src/content/docs/engineering/nats-design.md §5 names; NATS_CA/NATS_TLS_FIRST are
// optional (empty/"false" in local compose).
type Config struct {
	URL      string
	Creds    string
	CA       string
	TLSFirst bool
}

// ConfigFromEnv reads NATS_URL, NATS_CREDS, NATS_CA, NATS_TLS_FIRST.
func ConfigFromEnv() Config {
	return Config{
		URL:      os.Getenv("NATS_URL"),
		Creds:    os.Getenv("NATS_CREDS"),
		CA:       os.Getenv("NATS_CA"),
		TLSFirst: os.Getenv("NATS_TLS_FIRST") == "true",
	}
}

// Connect dials with the shared options: creds, optional root CA / TLS-first, infinite
// reconnect with jitter, and Name("<service>-<instance>").
func Connect(cfg Config, service, instance string, extra ...nats.Option) (*nats.Conn, error) {
	opts := []nats.Option{
		nats.UserCredentials(cfg.Creds),
		nats.Name(service + "-" + instance),
		nats.MaxReconnects(-1),
		nats.CustomReconnectDelay(reconnectWithJitter),
	}
	if cfg.CA != "" {
		opts = append(opts, nats.RootCAs(cfg.CA))
	}
	if cfg.TLSFirst {
		opts = append(opts, nats.TLSHandshakeFirst())
	}
	opts = append(opts, extra...)
	return nats.Connect(cfg.URL, opts...)
}

// reconnectWithJitter backs off 1-30s with jitter, per apps/docs/src/content/docs/engineering/nats-design.md §5's "infinite
// reconnect with jitter" (nats.go's own ReconnectWait is a fixed delay, no jitter -- this
// callback form is the library's documented way to add it).
func reconnectWithJitter(attempts int) time.Duration {
	base := time.Duration(attempts) * time.Second
	if base > 30*time.Second {
		base = 30 * time.Second
	}
	if base < time.Second {
		base = time.Second
	}
	jitter := time.Duration(rand.Int63n(int64(base / 2)))
	return base + jitter
}

// DrainOnSignal blocks until SIGTERM/SIGINT, then drains nc (flushes buffered publishes and
// unsubscribes cleanly) before returning.
func DrainOnSignal(nc *nats.Conn) {
	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGTERM, syscall.SIGINT)
	<-stop
	_ = nc.Drain()
}
