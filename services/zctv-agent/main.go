// zctv-agent: the sidecar of one zc8 video gateway (DECISIONS.md D32, revised). It runs next to a
// MediaMTX -- same pod in Kubernetes, same network namespace in docker-compose, same host on a
// campus LAN -- and only ever dials out:
//
//   - NATS (nats.go, D74) once the first HTTPS sync says where it is: config pushes, heartbeat, readings,
//     commands (status, resync, restart, probe, discover); HTTPS stays the fallback
//   - POST {ZC8_API_URL}/api/tv/agent/sync (Bearer ZCTV_TOKEN, long-poll): reports what
//     MediaMTX is serving, gets this gateway's camera paths and its signing key; then makes MediaMTX's
//     cam/* paths exactly those (control API on localhost)
//   - serves MediaMTX's auth hook on AUTH_LISTEN (localhost): viewers need a play token apps/api
//     signed with this gateway's key for that one path; pushing cameras a publish token for pub/*
//
// When apps/api is unreachable the agent keeps the last config and key it had, so cameras keep
// playing; tokens minted before the outage keep working until they expire.
//
// Env: ZC8_API_URL, ZCTV_TOKEN (ztv1_...), MEDIAMTX_API (default http://127.0.0.1:9997),
// AUTH_LISTEN (default 127.0.0.1:9996), HEALTH_LISTEN (optional, e.g. :9995 -- GET /healthz on the pod
// IP for Kubernetes probes, and GET /metrics: this gateway's totals, metrics.go; the auth hook itself stays
// on localhost), MEDIAMTX_METRICS (default http://127.0.0.1:9998/metrics, "" = off), POLL_WAIT_SEC
// (long-poll, default 25), NATS_URL (overrides the address apps/api gives), NATS_CA, NATS_TLS_FIRST,
// NATS_DISABLED=true (HTTPS only).
package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

const version = "0.5.0"

type syncReq struct {
	Etag            string      `json:"etag,omitempty"`
	Wait            int         `json:"wait"`
	AgentVersion    string      `json:"agentVersion"`
	MediamtxVersion string      `json:"mediamtxVersion,omitempty"`
	Error           *string     `json:"error"`
	Paths           []PathState `json:"paths"`
}

type syncRes struct {
	Enabled    bool   `json:"enabled"`
	GatewayID  string `json:"gatewayId"`
	Etag       string `json:"etag"`
	SigningKey string `json:"signingKey"`
	Paths      []Path `json:"paths"`
	// video devices to check and listen to (D71, watch.go); older APIs omit it
	Watch []WatchEntry `json:"watch"`
	// MediaMTX's WebRTC public addresses, set in zc8 (D74); empty = MediaMTX's own
	PublicHosts []string `json:"publicHosts"`
	// MediaMTX global settings set in zc8 (D77; allowlisted by apps/api)
	Mediamtx map[string]any `json:"mediamtx"`
	// how to reach NATS (D74), in the HTTPS answer only
	Nats *natsBoot `json:"nats"`
}

type state struct {
	mu    sync.RWMutex
	key   []byte
	etag  string
	want  []Path
	hosts []string
	mtx   map[string]any
}

func (s *state) signingKey() []byte {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.key
}

func env(k, def string) string {
	if v := strings.TrimSpace(os.Getenv(k)); v != "" {
		return v
	}
	return def
}

func main() {
	runKept() // a newer kept update (update.go) takes over before anything starts
	agentLog := newRing()
	mtxLog := newRing()
	log := slog.New(slog.NewTextHandler(teeWriter{out: os.Stdout, r: agentLog}, nil))
	slog.SetDefault(log)
	api := strings.TrimRight(env("ZC8_API_URL", ""), "/")
	token := env("ZCTV_TOKEN", "")
	if api == "" || !strings.HasPrefix(token, "ztv1_") {
		log.Error("ZC8_API_URL and ZCTV_TOKEN (ztv1_...) are required")
		os.Exit(2)
	}
	wait, _ := strconv.Atoi(env("POLL_WAIT_SEC", "25"))
	m := mtx{base: strings.TrimRight(env("MEDIAMTX_API", "http://127.0.0.1:9997"), "/"), client: &http.Client{Timeout: 10 * time.Second}}
	st := &state{}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	// ---- auth hook
	mux := http.NewServeMux()
	mux.HandleFunc("POST /auth", func(w http.ResponseWriter, r *http.Request) {
		var req authReq
		if err := json.NewDecoder(io.LimitReader(r.Body, 64<<10)).Decode(&req); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		if decide(req, st.signingKey(), time.Now()) {
			w.WriteHeader(http.StatusOK)
			return
		}
		if !(req.Action == "read" && loopback(req.IP)) {
			slog.Warn("auth refused", "action", req.Action, "protocol", req.Protocol, "path", req.Path, "ip", req.IP, "why", denyReason(req, st.signingKey(), time.Now()))
		}
		w.WriteHeader(http.StatusUnauthorized)
	})
	health := func(w http.ResponseWriter, _ *http.Request) {
		if st.signingKey() == nil {
			http.Error(w, "no config yet", http.StatusServiceUnavailable)
			return
		}
		_, _ = w.Write([]byte("ok"))
	}
	mux.HandleFunc("GET /healthz", health)
	if addr := env("HEALTH_LISTEN", ""); addr != "" {
		hm := http.NewServeMux()
		hm.HandleFunc("GET /healthz", health)
		// gateway totals for Prometheus (metrics.go); MediaMTX's own endpoint stays on localhost
		hm.HandleFunc("GET /metrics", metricsHandler(env("MEDIAMTX_METRICS", "http://127.0.0.1:9998/metrics"), st))
		go func() {
			hs := &http.Server{Addr: addr, Handler: hm, ReadHeaderTimeout: 5 * time.Second}
			if err := hs.ListenAndServe(); err != nil {
				log.Error("health listener", "err", err)
			}
		}()
	}
	srv := &http.Server{Addr: env("AUTH_LISTEN", "127.0.0.1:9996"), Handler: mux, ReadHeaderTimeout: 5 * time.Second}
	go func() {
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Error("auth hook", "err", err)
			os.Exit(1)
		}
	}()
	log.Info("zctv-agent up", "version", version, "api", api, "auth", srv.Addr, "mediamtx", m.base)

	gw := gatewayOf(token)
	started := time.Now()
	// MediaMTX's log, shared on a volume (logs.go); "" = not available
	logFile := env("MEDIAMTX_LOG_FILE", "")
	if logFile != "" && !prepareLogFile(logFile) {
		log.Warn("MEDIAMTX_LOG_FILE isn't writable (no shared volume?): MediaMTX logs won't be readable from zc8", "file", logFile)
		logFile = ""
	}
	if logFile != "" {
		go tailMediamtx(ctx, logFile, mtxLog, log)
	}

	// ---- video devices (D71): reachability + events, sent over NATS (else HTTPS)
	wt := newWatcher(log)
	var lk atomic.Pointer[link]
	go wt.post(ctx, api, token, func(b []reading) error { return lk.Load().publishReadings(b) })

	// ---- config: from the HTTPS long-poll or a NATS push, applied the same way
	var lastErr atomic.Pointer[string]
	kick := make(chan struct{}, 1)
	apply := func(res *syncRes) {
		key, kerr := base64.StdEncoding.DecodeString(res.SigningKey)
		st.mu.Lock()
		if res.Enabled && kerr == nil && len(key) >= 16 {
			st.key = key
		} else if !res.Enabled {
			st.key = nil // disabled gateway: nobody plays
		}
		changed := st.etag != res.Etag
		st.etag, st.want, st.hosts, st.mtx = res.Etag, res.Paths, res.PublicHosts, res.Mediamtx
		st.mu.Unlock()
		if changed {
			log.Info("config", "etag", res.Etag, "paths", len(res.Paths), "watch", len(res.Watch), "enabled", res.Enabled, "publicHosts", len(res.PublicHosts))
		}
		if res.Enabled {
			wt.set(ctx, res.Watch)
		} else {
			wt.set(ctx, nil)
		}
		select {
		case kick <- struct{}{}:
		default:
		}
	}

	// ---- reconcile MediaMTX: on every config, and every 30 s (a restarted MediaMTX gets its paths back)
	go func() {
		t := time.NewTicker(30 * time.Second)
		defer t.Stop()
		for ctx.Err() == nil {
			select {
			case <-ctx.Done():
				return
			case <-kick:
			case <-t.C:
			}
			st.mu.RLock()
			want, hosts := st.want, st.hosts
			global := map[string]any{}
			for k, v := range st.mtx {
				global[k] = v
			}
			st.mu.RUnlock()
			if len(hosts) > 0 { // empty = MediaMTX's own setting
				global["webrtcAdditionalHosts"] = hosts
			}
			if logFile != "" {
				global["logDestinations"] = []string{"stdout", "file"}
				global["logFile"] = logFile
			}
			rctx, cancel := context.WithTimeout(ctx, 30*time.Second)
			a, u, d, rerr := m.reconcile(rctx, want)
			if rerr == nil {
				if changed, gerr := m.applyGlobal(rctx, global); gerr != nil {
					rerr = gerr
				} else if len(changed) > 0 {
					log.Info("mediamtx settings applied", "keys", strings.Join(changed, ","))
				}
			}
			cancel()
			if rerr != nil {
				msg := rerr.Error()
				lastErr.Store(&msg)
				log.Warn("mediamtx reconcile", "err", rerr)
			} else {
				lastErr.Store(nil)
				if a+u+d > 0 {
					log.Info("paths reconciled", "added", a, "updated", u, "removed", d)
				}
			}
		}
	}()

	status := func() heartbeat {
		hctx, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		st.mu.RLock()
		etag, hosts := st.etag, st.hosts
		st.mu.RUnlock()
		paths := m.states(hctx)
		if paths == nil {
			paths = []PathState{}
		}
		return heartbeat{Version: version, MediamtxVersion: m.version(hctx), UptimeS: int64(time.Since(started).Seconds()), Etag: etag, Error: lastErr.Load(), Paths: paths, PublicHosts: hosts, Platform: runtime.GOOS + "/" + runtime.GOARCH + armVariant(), MediamtxLog: logFile != ""}
	}
	run := func(cctx context.Context, c command) cmdReply {
		switch c.Command {
		case "status":
			return cmdReply{OK: true, Data: status()}
		case "resync":
			lk.Load().requestConfig()
			return cmdReply{OK: true}
		case "restart":
			// the container runtime / service manager starts us again (restart: unless-stopped, k8s)
			go func() { time.Sleep(500 * time.Millisecond); log.Warn("restart requested by zc8"); os.Exit(0) }()
			return cmdReply{OK: true}
		case "probe":
			var a probeArgs
			if err := json.Unmarshal(c.Args, &a); err != nil || a.Host == "" {
				return cmdReply{Error: "probe needs profile, host, httpPort, username, password"}
			}
			info, err := probe(cctx, a)
			if err != nil {
				var pe probeError
				if errors.As(err, &pe) {
					return cmdReply{Error: pe.msg, Code: pe.code}
				}
				return cmdReply{Error: err.Error()}
			}
			return cmdReply{OK: true, Data: info}
		case "logs":
			var a struct {
				Source string `json:"source"`
				Lines  int    `json:"lines"`
				Filter string `json:"filter"`
			}
			_ = json.Unmarshal(c.Args, &a)
			n := min(max(a.Lines, 1), 1000)
			if a.Source == "mediamtx" {
				if logFile == "" {
					return cmdReply{Error: "MediaMTX's log isn't shared with the agent (set MEDIAMTX_LOG_FILE on a volume both containers mount)", Code: "unavailable"}
				}
				return cmdReply{OK: true, Data: mtxLog.last(n, a.Filter)}
			}
			return cmdReply{OK: true, Data: agentLog.last(n, a.Filter)}
		case "update":
			var a updateArgs
			if err := json.Unmarshal(c.Args, &a); err != nil {
				return cmdReply{Error: "update needs version, sha256, path"}
			}
			if !newer(a.Version, version) {
				return cmdReply{Error: "version " + a.Version + " isn't newer than " + version, Code: "current"}
			}
			dctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
			defer cancel()
			path, err := download(dctx, api, token, a)
			if err != nil {
				return cmdReply{Error: err.Error()}
			}
			log.Warn("update downloaded and verified: restarting into it", "version", a.Version)
			go func() {
				time.Sleep(500 * time.Millisecond)
				if err := restartInto(path); err != nil {
					log.Error("update: can't start the new binary (keeping this one)", "err", err)
				}
			}()
			return cmdReply{OK: true, Data: map[string]string{"version": a.Version}}
		case "discover":
			var a struct {
				Seconds int `json:"seconds"`
			}
			_ = json.Unmarshal(c.Args, &a)
			wait := time.Duration(min(max(a.Seconds, 1), 10)) * time.Second
			list, err := discover(cctx, wait)
			if err != nil {
				return cmdReply{Error: err.Error()}
			}
			return cmdReply{OK: true, Data: list}
		}
		return cmdReply{Error: "unknown command " + c.Command}
	}

	// ---- HTTPS sync: the first config and NATS address; afterwards the fallback whenever NATS is down
	client := &http.Client{Timeout: time.Duration(wait+15) * time.Second}
	backoff := time.Second
	natsTried := time.Time{}
	// MediaMTX unreachable on localhost for this long = our network namespace is gone (docker compose:
	// MediaMTX restarted under network_mode: service:mediamtx) or MediaMTX is down: exit, so the
	// container runtime restarts us joined to the current one. An unreachable apps/api never does this.
	lastMtx := time.Now()
	go func() {
		for ctx.Err() == nil {
			sleep(ctx, 5*time.Second)
			pctx, cancel := context.WithTimeout(ctx, 3*time.Second)
			err := m.do(pctx, "GET", "/v3/config/global/get", nil, nil)
			cancel()
			if err == nil {
				lastMtx = time.Now()
			} else if time.Since(lastMtx) > 30*time.Second {
				log.Error("mediamtx unreachable on localhost for 30 s: exiting to be restarted", "err", err)
				os.Exit(3)
			}
		}
	}()
	for ctx.Err() == nil {
		if lk.Load().live() {
			sleep(ctx, 10*time.Second) // NATS pushes config and carries the heartbeat
			continue
		}
		st.mu.RLock()
		etag := st.etag
		st.mu.RUnlock()
		hb := status()
		// a short poll while a NATS connection is still coming up, the long one otherwise
		w := wait
		if lk.Load() != nil {
			w = 5
		}
		body, _ := json.Marshal(syncReq{Etag: etag, Wait: w, AgentVersion: version, MediamtxVersion: hb.MediamtxVersion, Error: hb.Error, Paths: hb.Paths})
		res, err := post(ctx, client, api+"/api/tv/agent/sync", token, body)
		if err != nil {
			if ctx.Err() != nil {
				break
			}
			log.Warn("sync failed (keeping the last config)", "err", err, "retry", backoff)
			sleep(ctx, backoff)
			backoff = min(backoff*2, time.Minute)
			continue
		}
		backoff = time.Second
		if res != nil {
			apply(res)
			if res.Nats != nil && lk.Load() == nil && time.Since(natsTried) > time.Minute && env("NATS_DISABLED", "") != "true" {
				natsTried = time.Now()
				if l, err := startLink(ctx, log, *res.Nats, token, gw, apply, status, run); err != nil {
					log.Warn("nats unavailable (HTTPS only; retrying in a minute)", "err", err)
				} else {
					lk.Store(l)
				}
			}
		}
	}
	shut, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	_ = srv.Shutdown(shut)
}

// gatewayOf: the gateway id (32 hex) in ztv1_{gateway}_{secret}.
func gatewayOf(token string) string {
	parts := strings.SplitN(token, "_", 3)
	if len(parts) != 3 {
		return ""
	}
	return parts[1]
}

// post returns (nil, nil) on 304 (config unchanged).
func post(ctx context.Context, c *http.Client, url, token string, body []byte) (*syncRes, error) {
	req, err := http.NewRequestWithContext(ctx, "POST", url, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("authorization", "Bearer "+token)
	req.Header.Set("content-type", "application/json")
	res, err := c.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	switch {
	case res.StatusCode == http.StatusNotModified:
		return nil, nil
	case res.StatusCode != http.StatusOK:
		b, _ := io.ReadAll(io.LimitReader(res.Body, 300))
		return nil, fmt.Errorf("%d %s", res.StatusCode, strings.TrimSpace(string(b)))
	}
	var out syncRes
	if err := json.NewDecoder(res.Body).Decode(&out); err != nil {
		return nil, err
	}
	return &out, nil
}

func sleep(ctx context.Context, d time.Duration) {
	select {
	case <-ctx.Done():
	case <-time.After(d):
	}
}
