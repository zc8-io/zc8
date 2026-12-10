package internal

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/nats-io/nats.go"

	agentpkg "github.com/zc8-io/zc8/packages/go-agent"
)

// Version: set at build time (build.sh: -X ...internal.Version=).
var Version = "0.4.0"

// ReleaseKeys: the release public keys this build trusts for self-update (D97), set at build time
// (build.sh: -X ...internal.ReleaseKeys=, from ZC_RELEASE_KEYS); the setting release_keys replaces them.
var ReleaseKeys = ""

// Agent ties pairing, the kiosk windows and the NATS session together (DECISIONS.md D34, D49).
type Agent struct {
	API      API
	WebURL   string // where /d lives (default: the API's own origin -- the edge serves both)
	StateDir string
	Wall     *Wall
	System   *System
	Updater  *agentpkg.Updater // D97: signed self-update (nil: off)

	mu        sync.Mutex
	boot      Bootstrap
	token     string
	playerURL string
	screens   []ScreenState
	monitors  []Monitor
	screen    string // last commanded state: on | off | ""
	takeover  string // D72: a URL every screen shows until the platform clears it ("" = normal)
}

func (a *Agent) tokenPath() string { return filepath.Join(a.StateDir, "token") }

func (a *Agent) loadToken() string {
	b, err := os.ReadFile(a.tokenPath())
	if err != nil {
		return ""
	}
	t := strings.TrimSpace(string(b))
	if !strings.HasPrefix(t, "zk1_") { // D75
		return ""
	}
	return t
}

func (a *Agent) saveToken(t string) error {
	if err := os.MkdirAll(a.StateDir, 0o700); err != nil {
		return err
	}
	tmp := a.tokenPath() + ".tmp"
	if err := os.WriteFile(tmp, []byte(t+"\n"), 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, a.tokenPath())
}

// pair runs the pairing flow until someone pairs the code (new code when one expires). The browser
// shows the code and its QR on zc8's own page (/d#pair={code}); the agent reports the monitors it
// found, so pairing creates one screen per monitor (D49).
func (a *Agent) pair(ctx context.Context) (string, error) {
	host, _ := os.Hostname()
	for ctx.Err() == nil {
		a.monitors = DetectMonitors()
		p, err := a.API.StartPairing(PairingInfo{Monitors: a.monitors, Hostname: host, Agent: Version})
		if err != nil {
			log.Printf("[pairing] %v; retrying in 15s", err)
			sleep(ctx, 15*time.Second)
			continue
		}
		a.Wall.Single(strings.TrimRight(a.webURL(), "/") + "/d#pair=" + p.Code)
		log.Printf("[pairing] code %s (%d monitors) -- scan the QR or enter it in zc8 → Displays → Pair a player", p.Code, len(a.monitors))
		for ctx.Err() == nil {
			sleep(ctx, 3*time.Second)
			token, err := a.API.PollPairing(p)
			if err != nil {
				log.Printf("[pairing] %v", err)
				break // expired: new code
			}
			if token != "" {
				return token, nil
			}
		}
	}
	return "", ctx.Err()
}

func (a *Agent) webURL() string {
	if a.WebURL != "" {
		return a.WebURL
	}
	return a.API.Base
}

// Run never returns until ctx is done.
func (a *Agent) Run(ctx context.Context) error {
	for ctx.Err() == nil {
		a.token = a.loadToken()
		if a.token == "" {
			t, err := a.pair(ctx)
			if err != nil {
				return err
			}
			if err := a.saveToken(t); err != nil {
				return err
			}
			a.token = t
			log.Printf("[pairing] paired")
		}
		boot, err := a.API.Bootstrap(a.token)
		if errors.Is(err, ErrRevoked) {
			log.Printf("[agent] token revoked: pairing again")
			_ = os.Remove(a.tokenPath())
			continue
		}
		if err != nil {
			log.Printf("[agent] bootstrap: %v; retrying in 20s", err)
			sleep(ctx, 20*time.Second)
			continue
		}
		a.boot = boot
		a.monitors = DetectMonitors()
		if screens, err := a.API.Screens(a.token); err == nil {
			a.showScreens(boot.PlayerURL, screens, false)
		} else {
			log.Printf("[agent] screens: %v", err)
			a.showScreens(boot.PlayerURL, nil, false)
		}
		if boot.NATSURL == nil || *boot.NATSURL == "" {
			log.Printf("[agent] the platform has no NATS endpoint for displays (NATS_DISPLAY_URL): kiosk only, checking again in 5 min")
			sleep(ctx, 5*time.Minute)
			continue
		}
		if err := a.session(ctx, *boot.NATSURL); err != nil && ctx.Err() == nil {
			log.Printf("[agent] NATS session ended: %v; reconnecting in 10s", err)
			sleep(ctx, 10*time.Second)
		}
	}
	return ctx.Err()
}

// One window per screen on its monitor, each at {playerUrl}/{screen}; the page picks the token up
// from the fragment and keeps it (apps/web features/displays/PlayerPage.tsx).
func (a *Agent) showScreens(base string, screens []ScreenState, force bool) {
	if base == "" {
		return
	}
	a.mu.Lock()
	a.playerURL = base
	if screens != nil {
		a.screens = screens
	}
	list := a.screens
	takeover := a.takeover
	a.mu.Unlock()
	a.Wall.Screens(base, a.token, takeover, list, a.monitors, force)
}

func (a *Agent) subject(kind string) string {
	return "dsp." + a.boot.Org + "." + a.boot.Display + "." + kind
}

func (a *Agent) session(ctx context.Context, url string) error {
	revoked := make(chan struct{}, 1)
	opts := []nats.Option{}
	if a.boot.SentinelCreds != nil && *a.boot.SentinelCreds != "" {
		path := filepath.Join(a.StateDir, "sentinel.creds")
		if err := os.WriteFile(path, []byte(*a.boot.SentinelCreds), 0o600); err != nil {
			return err
		}
		opts = append(opts, nats.UserCredentials(path))
	}
	nc, err := nats.Connect(url, append(opts,
		nats.Name("kiozc-"+a.boot.Display[:8]),
		nats.Token(a.token),
		nats.CustomInboxPrefix("_INBOX_dsp"+a.boot.Display),
		nats.MaxReconnects(-1),
		nats.ReconnectWait(5*time.Second),
		nats.ReconnectHandler(func(_ *nats.Conn) { log.Printf("[nats] reconnected"); go a.fetchState(nil) }),
		nats.DisconnectErrHandler(func(_ *nats.Conn, err error) { log.Printf("[nats] disconnected: %v", err) }),
		nats.ErrorHandler(func(_ *nats.Conn, _ *nats.Subscription, err error) {
			if strings.Contains(strings.ToLower(err.Error()), "authorization") {
				select {
				case revoked <- struct{}{}:
				default:
				}
			}
			log.Printf("[nats] %v", err)
		}),
	)...)
	if err != nil {
		return err
	}
	defer nc.Close()
	log.Printf("[nats] connected as display %s (org %s)", a.boot.Display, a.boot.OrgSlug)

	if _, err := nc.Subscribe("dcmd."+a.boot.Org+"."+a.boot.Display, a.onCommand); err != nil {
		return err
	}
	if _, err := nc.Subscribe(a.subject("state"), func(m *nats.Msg) { a.applyState(m.Data) }); err != nil {
		return err
	}
	a.fetchState(nc)
	a.heartbeat(nc)
	t := time.NewTicker(15 * time.Second)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return nil
		case <-revoked:
			return errors.New("authorization rejected (token revoked?)")
		case <-t.C:
			a.heartbeat(nc)
		}
	}
}

var stateConn struct {
	sync.Mutex
	nc *nats.Conn
}

func (a *Agent) fetchState(nc *nats.Conn) {
	stateConn.Lock()
	if nc != nil {
		stateConn.nc = nc
	}
	c := stateConn.nc
	stateConn.Unlock()
	if c == nil {
		return
	}
	// The platform answers on dsp.{org}.{display}.state, which session() subscribes to.
	if err := c.Publish("dspapi."+a.boot.Org+"."+a.boot.Display+".state", nil); err != nil {
		log.Printf("[state] request: %v", err)
	}
}

func (a *Agent) applyState(raw []byte) {
	var s struct {
		Error     string        `json:"error"`
		PlayerURL string        `json:"playerUrl"`
		Name      string        `json:"name"`
		Screens   []ScreenState `json:"screens"`
		Takeover  *struct {
			URL string `json:"url"`
		} `json:"takeover"`
	}
	if err := json.Unmarshal(raw, &s); err != nil || s.Error != "" {
		log.Printf("[state] bad state: %s %v", s.Error, err)
		return
	}
	if s.Screens == nil {
		s.Screens = []ScreenState{}
	}
	takeover := ""
	if s.Takeover != nil && (strings.HasPrefix(s.Takeover.URL, "https://") || strings.HasPrefix(s.Takeover.URL, "http://")) {
		takeover = s.Takeover.URL
	}
	a.mu.Lock()
	changed := a.takeover != takeover
	a.takeover = takeover
	a.mu.Unlock()
	if changed {
		if takeover != "" {
			log.Printf("[takeover] every screen shows %s until it is cleared", takeover)
		} else {
			log.Printf("[takeover] cleared: back to the screens' own content")
		}
	}
	a.showScreens(s.PlayerURL, s.Screens, false)
}

func (a *Agent) heartbeat(nc *nats.Conn) {
	f := a.System.Facts()
	f["version"] = Version
	running, total := a.Wall.Running()
	f["browser_running"] = total > 0 && running == total
	f["browser_windows"] = total
	f["browser_restarts"] = a.Wall.Restarts()
	f["browser_disabled"] = a.Wall.Base.Disabled
	// what the Displays app offers as "physical output" for each screen
	f["monitors"] = DetectMonitors()
	a.mu.Lock()
	if a.screen != "" {
		f["screen"] = a.screen
	}
	f["takeover"] = a.takeover != ""
	a.mu.Unlock()
	f["at"] = time.Now().UTC().Format(time.RFC3339)
	b, _ := json.Marshal(f)
	if err := nc.Publish(a.subject("hb"), b); err != nil {
		log.Printf("[hb] %v", err)
		return
	}
	if a.Updater != nil && nc.Flush() == nil {
		a.Updater.Confirm() // a new version that reached the platform works: no rollback
	}
}

// update: install the newest signed release (D97) and restart into it; the reply goes out first.
func (a *Agent) update(m *nats.Msg) {
	r := reply{OK: true}
	if a.Updater == nil {
		r = reply{OK: false, Error: "self-update is off on this player (no release keys, or not run from its installed copy)"}
	} else {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
		v, err := a.Updater.Check(ctx)
		cancel()
		switch {
		case errors.Is(err, agentpkg.ErrCurrent):
			r.Data = map[string]any{"version": Version, "current": true}
		case err != nil:
			r = reply{OK: false, Error: err.Error()}
		default:
			r.Data = map[string]any{"from": Version, "to": v}
		}
	}
	b, _ := json.Marshal(r)
	_ = m.Respond(b)
	if r.OK && r.Data["to"] != nil {
		RestartForUpdate()
	}
}

// RestartForUpdate: exit so the service manager starts the new binary (every one restarts on a failure code).
func RestartForUpdate() {
	time.Sleep(time.Second)
	os.Exit(agentpkg.ExitRestart)
}

// AutoUpdate: with the setting auto_update=true, checks for a newer signed release every 6 hours.
func (a *Agent) AutoUpdate(ctx context.Context) {
	if a.Updater == nil || Setting("auto_update") != "true" {
		return
	}
	for {
		sleep(ctx, 6*time.Hour)
		if ctx.Err() != nil {
			return
		}
		if v, err := a.Updater.Check(ctx); err == nil {
			log.Printf("[update] installed %s", v)
			RestartForUpdate()
		} else if !errors.Is(err, agentpkg.ErrCurrent) {
			log.Printf("[update] %v", err)
		}
	}
}

type reply struct {
	OK    bool           `json:"ok"`
	Error string         `json:"error,omitempty"`
	Data  map[string]any `json:"data,omitempty"`
}

func (a *Agent) onCommand(m *nats.Msg) {
	var c struct {
		Command string `json:"command"`
	}
	_ = json.Unmarshal(m.Data, &c)
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	r := reply{OK: true}
	fail := func(err error) {
		if err != nil {
			r = reply{OK: false, Error: err.Error()}
		}
	}
	log.Printf("[cmd] %s", c.Command)
	switch c.Command {
	case "reload":
		a.monitors = DetectMonitors() // monitors plugged in since: placed again
		a.mu.Lock()
		u := a.playerURL
		a.mu.Unlock()
		a.showScreens(u, nil, true)
	case "screen_on", "screen_off":
		on := c.Command == "screen_on"
		fail(a.System.Screen(ctx, on))
		if r.OK {
			a.mu.Lock()
			a.screen = map[bool]string{true: "on", false: "off"}[on]
			a.mu.Unlock()
		}
	case "screenshot":
		shot, err := a.System.Screenshot(ctx)
		fail(err)
		if err == nil {
			r.Data = map[string]any{"jpeg": shot}
		}
	case "status":
		r.Data = a.System.Facts()
		running, total := a.Wall.Running()
		r.Data["browser_running"] = total > 0 && running == total
		r.Data["monitors"] = DetectMonitors()
		r.Data["version"] = Version
	case "update":
		go a.update(m) // a download can take minutes: answered when done
		return
	case "reboot":
		// Answer first: the reboot kills this process.
		b, _ := json.Marshal(reply{OK: true})
		_ = m.Respond(b)
		go func() {
			time.Sleep(time.Second)
			if err := a.System.Reboot(context.Background()); err != nil {
				log.Printf("[cmd] reboot failed: %v", err)
			}
		}()
		return
	default:
		r = reply{OK: false, Error: "unknown command " + c.Command}
	}
	b, _ := json.Marshal(r)
	if err := m.Respond(b); err != nil {
		log.Printf("[cmd] respond: %v", err)
	}
}

func sleep(ctx context.Context, d time.Duration) {
	select {
	case <-ctx.Done():
	case <-time.After(d):
	}
}
