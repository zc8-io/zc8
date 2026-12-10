// zc-agent: a managed site's supervisor and its only link to the zc8 SaaS (DECISIONS.md D84; apps/docs
// engineering/sites.md). One per site (a deploy/node install on a VM or Pi), next to the site's containers:
//
//   - enrolls once with a one-time code: creates its NKey (STATE_DIR/site.nk, never sent anywhere), sends the
//     public key + the code signed with it to {ZC_API_URL}/api/sites/enroll
//   - signs in to the SaaS NATS with zst1_{public key}_{signature of the connection nonce} (nats-auth RoleSite)
//   - heartbeat every 30 s on site.{id}.hb: release version, protocol, capabilities, containers, host, data
//     backlog, SRE summary (from the containers' health), the update it is applying
//   - relays the site's DATA stream to the SaaS (store and forward: acked at the site only after the SaaS's
//     JetStream acked it; deduplicated by Nats-Msg-Id) -- relay.go
//   - answers commands on scmd.{id} (status, resync, restart, logs, backup) -- commands.go
//   - applies the signed release in its desired state (site.{id}.cfg): verify with ZC_RELEASE_KEYS, pull by
//     digest, backup, compose up, health check, roll back on failure -- apply.go
package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	update "github.com/zc8-io/zc8/packages/go-update"
	"github.com/nats-io/nats.go"
	"github.com/nats-io/nkeys"
)

// version: set at build time (-ldflags "-X main.version=..."). The site's *release* version is separate
// (STATE_DIR/release.json, written after each successful update; ZC_SITE_VERSION before the first one).
var version = "dev"

// Protocol: what this agent speaks with the SaaS (D84 §7). The SaaS serves its own and the two before.
const protocol = 1

var capabilities = []string{"heartbeat", "relay", "config", "compose-update", "rollback", "status", "resync", "restart", "logs", "backup"}

func env(k, def string) string {
	if v := strings.TrimSpace(os.Getenv(k)); v != "" {
		return v
	}
	return def
}

type siteInfo struct {
	ID    string `json:"id"`
	Name  string `json:"name"`
	Org   string `json:"org"`
	OrgID string `json:"orgId"`
}

type natsBoot struct {
	URL           string `json:"url"`
	SentinelCreds string `json:"sentinelCreds"`
}

type bootRes struct {
	Site     siteInfo  `json:"site"`
	Nats     *natsBoot `json:"nats"`
	Protocol struct {
		Min int `json:"min"`
		Max int `json:"max"`
	} `json:"protocol"`
}

type desired struct {
	Schema   int      `json:"schema"`
	Site     siteInfo `json:"site"`
	Enabled  bool     `json:"enabled"`
	Protocol struct {
		Min int `json:"min"`
		Max int `json:"max"`
	} `json:"protocol"`
	UpdateNeeded bool   `json:"updateNeeded"`
	Kind         string `json:"kind"` // "site" | "peer" (step 6: another platform that only shares data)
	Relay        *struct {
		Filters []string `json:"filters"`
	} `json:"relay"`
	Update *struct {
		ID       string          `json:"id"`
		Version  string          `json:"version"`
		Now      bool            `json:"now"`
		Envelope update.Envelope `json:"envelope"`
	} `json:"update"`
	Config json.RawMessage `json:"config"` // step 3: applied to the site's own zc8 (config.go)
}

type agent struct {
	log      *slog.Logger
	api      string
	state    string
	kp       nkeys.KeyPair
	pub      string
	site     siteInfo
	keys     []ed25519.PublicKey
	nc       *nats.Conn
	started  time.Time
	relay    *relay
	docker   *docker
	mu       sync.Mutex
	cfg      *desired
	applying *updateState
	// applyLock: one update at a time. pendingReport: what a previous run left to report, sent once NATS is up.
	applyLock  sync.Mutex
	configLock sync.Mutex
	// config apply retry (config.go): the current wait and the version it is for
	configRetry        time.Duration
	configRetryVersion string
	pendingReport      func()
}

func main() {
	log := slog.New(slog.NewJSONHandler(os.Stdout, nil))
	if len(os.Args) > 1 && os.Args[1] == "version" {
		fmt.Println(version)
		return
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	a := &agent{log: log, api: strings.TrimRight(env("ZC_API_URL", ""), "/"), state: env("STATE_DIR", "/var/lib/zc-agent"), started: time.Now()}
	if a.api == "" {
		fatal(log, "ZC_API_URL is required (the zc8 platform that manages this site)")
	}
	var err error
	if a.keys, err = loadKeys(a.state); err != nil {
		fatal(log, err.Error())
	}
	if len(a.keys) == 0 {
		log.Warn("no release keys (ZC_RELEASE_KEYS): this site will refuse every update")
	}
	if err := os.MkdirAll(a.state, 0o700); err != nil {
		fatal(log, "STATE_DIR: "+err.Error())
	}
	if a.kp, err = loadOrCreateKey(filepath.Join(a.state, "site.nk")); err != nil {
		fatal(log, "site key: "+err.Error())
	}
	a.pub, _ = a.kp.PublicKey()
	a.docker = newDocker(log)

	boot, err := a.enrollOrBoot(ctx)
	if err != nil {
		fatal(log, err.Error())
	}
	a.site = boot.Site
	log.Info("zc-agent", "version", version, "site", a.site.ID, "name", a.site.Name, "release", a.releaseVersion(), "protocol", protocol)
	if boot.Protocol.Min > protocol || boot.Protocol.Max < protocol {
		log.Warn("the platform doesn't speak this agent's protocol: update-needed mode", "platform", boot.Protocol, "agent", protocol)
	}
	a.resumeUpdate(ctx)

	if boot.Nats == nil {
		fatal(log, "the platform has no NATS set up for sites")
	}
	if err := a.connect(boot.Nats); err != nil {
		fatal(log, "nats: "+err.Error())
	}
	defer a.nc.Drain()

	if url := env("SITE_NATS_URL", ""); url != "" {
		cu := newCatchup(log, a.state, a.api, a.pub, a.sign) // D96: gaps the relay could no longer send, as files
		a.relay = startRelay(ctx, log, a.nc, a.site, url, env("SITE_NATS_CREDS", ""), env("SITE_DATA_STREAM", "DATA"), cu)
	} else {
		log.Info("SITE_NATS_URL not set: no data relay")
	}

	t := time.NewTicker(30 * time.Second)
	defer t.Stop()
	a.beat()
	for {
		select {
		case <-ctx.Done():
			log.Info("stopping")
			return
		case <-t.C:
			a.beat()
		}
	}
}

func fatal(log *slog.Logger, msg string) {
	log.Error(msg)
	os.Exit(1)
}

// ---- keys ---------------------------------------------------------------------------------------------

// Release keys: ZC_RELEASE_KEYS, replaced by a signed rotation (STATE_DIR/release-keys) once one arrived.
func loadKeys(state string) ([]ed25519.PublicKey, error) {
	if b, err := os.ReadFile(filepath.Join(state, "release-keys")); err == nil {
		return update.ParseKeys(string(b))
	}
	return update.ParseKeys(env("ZC_RELEASE_KEYS", ""))
}

func loadOrCreateKey(path string) (nkeys.KeyPair, error) {
	if b, err := os.ReadFile(path); err == nil {
		return nkeys.FromSeed(bytes.TrimSpace(b))
	}
	kp, err := nkeys.CreateUser()
	if err != nil {
		return nil, err
	}
	seed, _ := kp.Seed()
	if err := os.WriteFile(path, append(seed, '\n'), 0o600); err != nil {
		return nil, err
	}
	return kp, nil
}

func (a *agent) sign(s string) string {
	sig, _ := a.kp.Sign([]byte(s))
	return base64.RawURLEncoding.EncodeToString(sig)
}

// ---- enrollment and boot ------------------------------------------------------------------------------

func (a *agent) post(ctx context.Context, path string, body any, out any) error {
	b, _ := json.Marshal(body)
	req, _ := http.NewRequestWithContext(ctx, http.MethodPost, a.api+path, bytes.NewReader(b))
	req.Header.Set("content-type", "application/json")
	res, err := (&http.Client{Timeout: 20 * time.Second}).Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	data, _ := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	if res.StatusCode != http.StatusOK {
		var e struct{ Error string }
		_ = json.Unmarshal(data, &e)
		if e.Error == "" {
			e.Error = strings.TrimSpace(string(data))
		}
		return fmt.Errorf("%s: %d %s", path, res.StatusCode, e.Error)
	}
	return json.Unmarshal(data, out)
}

func (a *agent) enrollOrBoot(ctx context.Context) (bootRes, error) {
	var res bootRes
	enrolled := filepath.Join(a.state, "site.json")
	if _, err := os.Stat(enrolled); err != nil {
		code := strings.ToUpper(strings.NewReplacer("-", "", " ", "").Replace(env("ZC_ENROLL_CODE", "")))
		if code == "" {
			return res, errors.New("not enrolled yet: set ZC_ENROLL_CODE to the code from Sites › New site")
		}
		err := a.post(ctx, "/api/sites/enroll", map[string]any{"code": code, "publicKey": a.pub, "sig": a.sign(code), "version": a.releaseVersion(), "platform": runtime.GOOS + "/" + runtime.GOARCH}, &res)
		if err != nil {
			return res, fmt.Errorf("enroll: %w", err)
		}
		b, _ := json.Marshal(res.Site)
		if err := os.WriteFile(enrolled, b, 0o600); err != nil {
			return res, err
		}
		a.log.Info("enrolled", "site", res.Site.ID, "name", res.Site.Name)
		return res, nil
	}
	// every start: how to reach NATS now; retried while the platform is unreachable (offline-first)
	for delay := 5 * time.Second; ; delay = min(delay*2, 5*time.Minute) {
		ts := time.Now().Unix()
		err := a.post(ctx, "/api/sites/boot", map[string]any{"publicKey": a.pub, "ts": ts, "sig": a.sign("boot:" + strconv.FormatInt(ts, 10))}, &res)
		if err == nil {
			return res, nil
		}
		if strings.Contains(err.Error(), " 403 ") {
			return res, fmt.Errorf("the platform refused this site (disabled, or its key was reset: re-enroll): %w", err)
		}
		a.log.Warn("platform unreachable, retrying", "err", err, "in", delay)
		select {
		case <-ctx.Done():
			return res, ctx.Err()
		case <-time.After(delay):
		}
	}
}

// ---- NATS ---------------------------------------------------------------------------------------------

func (a *agent) connect(boot *natsBoot) error {
	jwt, err := nkeys.ParseDecoratedJWT([]byte(boot.SentinelCreds))
	if err != nil {
		return fmt.Errorf("sentinel creds: %w", err)
	}
	skp, err := nkeys.ParseDecoratedNKey([]byte(boot.SentinelCreds))
	if err != nil {
		return fmt.Errorf("sentinel creds: %w", err)
	}
	// The sentinel signs the nonce for the server; the token carries this site's own signature of the same
	// nonce (nats.go calls the signature callback before the token handler, on every (re)connect).
	var nonce []byte
	opts := []nats.Option{
		nats.UserJWT(func() (string, error) { return jwt, nil }, func(n []byte) ([]byte, error) { nonce = append([]byte(nil), n...); return skp.Sign(n) }),
		nats.TokenHandler(func() string { return "zst1_" + a.pub + "_" + a.sign(string(nonce)) }),
		nats.Name("zc-agent " + version),
		nats.CustomInboxPrefix("_INBOX_site" + a.site.ID),
		nats.MaxReconnects(-1),
		nats.ReconnectWait(2 * time.Second),
		nats.RetryOnFailedConnect(true),
		nats.DisconnectErrHandler(func(_ *nats.Conn, err error) { a.log.Warn("nats disconnected", "err", err) }),
		nats.ReconnectHandler(func(_ *nats.Conn) { a.log.Info("nats reconnected"); a.requestConfig() }),
		nats.ErrorHandler(func(_ *nats.Conn, _ *nats.Subscription, err error) { a.log.Warn("nats", "err", err) }),
	}
	if ca := env("NATS_CA", ""); ca != "" {
		opts = append(opts, nats.RootCAs(ca))
	}
	if strings.EqualFold(env("NATS_TLS_FIRST", ""), "true") {
		opts = append(opts, nats.TLSHandshakeFirst())
	}
	nc, err := nats.Connect(env("NATS_URL", boot.URL), opts...)
	if err != nil {
		return err
	}
	a.nc = nc
	if _, err := nc.Subscribe("site."+a.site.ID+".cfg", func(m *nats.Msg) {
		var d desired
		if err := json.Unmarshal(m.Data, &d); err != nil {
			a.log.Warn("bad desired state", "err", err)
			return
		}
		a.onDesired(&d)
	}); err != nil {
		return err
	}
	if _, err := nc.Subscribe("scmd."+a.site.ID, a.onCommand); err != nil {
		return err
	}
	if a.pendingReport != nil {
		go a.pendingReport()
		a.pendingReport = nil
	}
	a.requestConfig()
	return nil
}

func (a *agent) requestConfig() {
	if a.nc != nil {
		_ = a.nc.Publish("siteapi."+a.site.ID+".config", []byte("{}"))
	}
}

func (a *agent) onDesired(d *desired) {
	a.mu.Lock()
	a.cfg = d
	a.mu.Unlock()
	if !d.Enabled {
		a.log.Warn("this site is disabled on the platform")
		if a.relay != nil {
			a.relay.setFilters(nil)
		}
		return
	}
	if a.relay != nil && d.Relay != nil {
		a.relay.setFilters(d.Relay.Filters)
	}
	if d.Update != nil {
		go a.apply(context.Background(), d)
	}
	if len(d.Config) > 0 {
		go a.applyConfig(context.Background(), d.Config)
	}
}

func (a *agent) event(v map[string]any) {
	if a.nc == nil {
		return
	}
	b, _ := json.Marshal(v)
	_ = a.nc.Publish("site."+a.site.ID+".evt", b)
}

// ---- heartbeat ----------------------------------------------------------------------------------------

func (a *agent) heartbeat() map[string]any {
	comps := a.docker.components()
	sre := map[string]any{"ok": 0, "warn": 0, "fail": 0}
	var failing []string
	ok, warn, fail := 0, 0, 0
	for _, c := range comps {
		switch {
		case c.State != "running" || c.Health == "unhealthy":
			fail++
			failing = append(failing, c.Name)
		case c.Health == "starting":
			warn++
		default:
			ok++
		}
	}
	sre["ok"], sre["warn"], sre["fail"], sre["failing"] = ok, warn, fail, failing
	hb := map[string]any{
		"version":      a.releaseVersion(),
		"agentVersion": version,
		"protocol":     protocol,
		"capabilities": capabilities,
		"platform":     runtime.GOOS + "/" + runtime.GOARCH,
		"uptimeS":      int(time.Since(a.started).Seconds()),
		"components":   comps,
		"host":         hostStats(a.state),
		"sre":          sre,
		"backups":      a.lastBackup(),
	}
	if a.relay != nil {
		hb["backlog"] = a.relay.backlog()
	}
	a.mu.Lock()
	if a.applying != nil {
		hb["update"] = a.applying
	}
	a.mu.Unlock()
	return hb
}

func (a *agent) beat() {
	if a.nc == nil || !a.nc.IsConnected() {
		return
	}
	b, _ := json.Marshal(a.heartbeat())
	if err := a.nc.Publish("site."+a.site.ID+".hb", b); err != nil {
		a.log.Warn("heartbeat", "err", err)
	}
}

// ---- release version on disk ---------------------------------------------------------------------------

type releaseFile struct {
	Version string            `json:"version"`
	Images  map[string]string `json:"images"`
	At      time.Time         `json:"at"`
}

func (a *agent) releaseVersion() string {
	var r releaseFile
	if b, err := os.ReadFile(filepath.Join(a.state, "release.json")); err == nil && json.Unmarshal(b, &r) == nil && r.Version != "" {
		return r.Version
	}
	return env("ZC_SITE_VERSION", version)
}
