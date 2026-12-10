package main

// zctv-agent on NATS (DECISIONS.md D74), the same way kiozc-agent works for TVs. The first HTTPS sync
// answer carries how to reach NATS (URL + the zero-permission sentinel creds that route the connection
// to services/nats-auth); the agent then signs in with its own gateway token (ztv1_), which only allows
// this gateway's subjects:
//
//	publishes  zctvapi.{gw}.config  on (re)connect and on "resync": "send me my config"
//	receives   zctv.{gw}.config     the answer, and a push on every change (cameras, keys, hosts)
//	publishes  zctv.{gw}.hb         every 15 s: version, MediaMTX version, uptime, paths, last error
//	publishes  zctv.{gw}.rd         camera readings (reachable, events), batched (watch.go)
//	answers    zcmd.{gw}            status | resync | restart | probe | discover
//
// While NATS is down the agent falls back to the HTTPS long-poll and readings endpoint, so a gateway
// whose network blocks NATS still works; only commands need NATS.

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"os"
	"strings"
	"sync/atomic"
	"time"

	"github.com/nats-io/nats.go"
	"github.com/nats-io/nkeys"
)

type natsBoot struct {
	URL           string `json:"url"`
	SentinelCreds string `json:"sentinelCreds"`
}

type heartbeat struct {
	Version         string      `json:"version"`
	MediamtxVersion string      `json:"mediamtxVersion,omitempty"`
	UptimeS         int64       `json:"uptimeS"`
	Etag            string      `json:"etag,omitempty"`
	Error           *string     `json:"error"`
	Paths           []PathState `json:"paths"`
	PublicHosts     []string    `json:"publicHosts,omitempty"`
	// for remote updates (D77): which release file fits, and whether MediaMTX's log is readable
	Platform    string `json:"platform"`
	MediamtxLog bool   `json:"mediamtxLog"`
}

type command struct {
	Command string          `json:"command"`
	Args    json.RawMessage `json:"args"`
}

type cmdReply struct {
	OK    bool   `json:"ok"`
	Error string `json:"error,omitempty"`
	Code  string `json:"code,omitempty"`
	Data  any    `json:"data,omitempty"`
}

type link struct {
	log       *slog.Logger
	gw        string
	nc        *nats.Conn
	gotConfig atomic.Bool
}

// live: connected and holding a config pushed over NATS (the HTTPS long-poll can rest).
func (l *link) live() bool {
	return l != nil && l.nc != nil && l.nc.IsConnected() && l.gotConfig.Load()
}

func (l *link) requestConfig() {
	if l.nc != nil {
		_ = l.nc.Publish("zctvapi."+l.gw+".config", []byte("{}"))
	}
}

// publishReadings: one batch on zctv.{gw}.rd; an error means "use HTTPS".
func (l *link) publishReadings(batch []reading) error {
	if l == nil || l.nc == nil || !l.nc.IsConnected() {
		return fmt.Errorf("nats not connected")
	}
	b, _ := json.Marshal(map[string]any{"items": batch})
	if err := l.nc.Publish("zctv."+l.gw+".rd", b); err != nil {
		return err
	}
	return l.nc.FlushTimeout(5 * time.Second)
}

// sentinelAuth: the sentinel creds file's JWT and seed, read from memory (the image has no writable disk).
func sentinelAuth(creds string) (nats.Option, error) {
	jwt, err := nkeys.ParseDecoratedJWT([]byte(creds))
	if err != nil {
		return nil, fmt.Errorf("sentinel creds: %w", err)
	}
	kp, err := nkeys.ParseDecoratedNKey([]byte(creds))
	if err != nil {
		return nil, fmt.Errorf("sentinel creds: %w", err)
	}
	return nats.UserJWT(func() (string, error) { return jwt, nil }, func(nonce []byte) ([]byte, error) { return kp.Sign(nonce) }), nil
}

// startLink connects and wires the subjects. apply gets every config, status builds a heartbeat, run
// executes one command (in its own goroutine: probe and discover take seconds).
func startLink(ctx context.Context, log *slog.Logger, boot natsBoot, token, gw string, apply func(*syncRes), status func() heartbeat, run func(context.Context, command) cmdReply) (*link, error) {
	url := env("NATS_URL", boot.URL)
	if url == "" || boot.SentinelCreds == "" {
		return nil, fmt.Errorf("apps/api gave no NATS address or sentinel creds")
	}
	auth, err := sentinelAuth(boot.SentinelCreds)
	if err != nil {
		return nil, err
	}
	l := &link{log: log, gw: gw}
	opts := []nats.Option{
		auth,
		nats.Token(token),
		nats.Name("zctv-agent " + version),
		nats.CustomInboxPrefix("_INBOX_zctv" + gw),
		nats.MaxReconnects(-1),
		nats.ReconnectWait(2 * time.Second),
		nats.DisconnectErrHandler(func(_ *nats.Conn, err error) {
			l.gotConfig.Store(false)
			log.Warn("nats disconnected (HTTPS fallback)", "err", err)
		}),
		nats.ReconnectHandler(func(_ *nats.Conn) {
			log.Info("nats reconnected")
			l.requestConfig()
		}),
	}
	if os.Getenv("NATS_CA") != "" {
		opts = append(opts, nats.RootCAs(os.Getenv("NATS_CA")))
	}
	if strings.EqualFold(os.Getenv("NATS_TLS_FIRST"), "true") {
		opts = append(opts, nats.TLSHandshakeFirst())
	}
	nc, err := nats.Connect(url, opts...)
	if err != nil {
		return nil, err
	}
	l.nc = nc
	if _, err := nc.Subscribe("zctv."+gw+".config", func(m *nats.Msg) {
		var res syncRes
		if err := json.Unmarshal(m.Data, &res); err != nil {
			log.Warn("nats config: bad message", "err", err)
			return
		}
		apply(&res)
		l.gotConfig.Store(true)
	}); err != nil {
		nc.Close()
		return nil, err
	}
	if _, err := nc.Subscribe("zcmd."+gw, func(m *nats.Msg) {
		var c command
		if err := json.Unmarshal(m.Data, &c); err != nil {
			b, _ := json.Marshal(cmdReply{Error: "bad command"})
			_ = m.Respond(b)
			return
		}
		go func() {
			cctx, cancel := context.WithTimeout(ctx, 30*time.Second)
			defer cancel()
			r := run(cctx, c)
			b, _ := json.Marshal(r)
			if err := m.Respond(b); err != nil {
				log.Warn("command reply failed", "command", c.Command, "err", err)
			}
		}()
	}); err != nil {
		nc.Close()
		return nil, err
	}
	l.requestConfig()
	go func() {
		t := time.NewTicker(15 * time.Second)
		defer t.Stop()
		for {
			if nc.IsConnected() {
				b, _ := json.Marshal(status())
				_ = nc.Publish("zctv."+gw+".hb", b)
			}
			select {
			case <-ctx.Done():
				nc.Close()
				return
			case <-t.C:
			}
		}
	}()
	log.Info("nats connected", "url", nc.ConnectedUrlRedacted())
	return l, nil
}
