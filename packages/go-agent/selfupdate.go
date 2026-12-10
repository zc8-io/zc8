// Package agent: what zc8's native host agents share (DECISIONS.md D97) -- for now, signed self-update.
//
// Native agents (kiozc-agent; pc-agent next) run as OS services, not containers, so they update themselves:
//
//  1. ask the platform for the newest release on their channel (GET {api}/api/agents/release): the signed
//     zc8 release envelope (packages/go-update, the offline keys tools/zc-release signs with) and where apps/api
//     serves the binary for this agent and platform;
//  2. open the envelope with the keys the agent carries (built in, or its settings) -- never the platform's word
//     alone: a changed database can't make an agent run anything unsigned;
//  3. download the binary through apps/api, check it against the SHA-256 in the signed manifest, and replace
//     the installed one, keeping the previous one (go-update Install);
//  4. exit with ExitRestart so the service manager (systemd Restart=always, launchd KeepAlive, Windows task
//     restart on failure) starts the new binary;
//  5. the new binary calls Guard first thing: an update not yet confirmed counts its starts, and after
//     MaxStarts starts without Confirm (its first heartbeat) the previous binary is put back.
package agent

import (
	"context"
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	update "github.com/zc8-io/zc8/packages/go-update"
)

// ExitRestart: the exit code after an update -- "failed" to every service manager, so all of them restart it.
const ExitRestart = 75

// MaxStarts: starts of a new version without a heartbeat before it is rolled back.
const MaxStarts = 3

var ErrCurrent = errors.New("already the newest release")

type Updater struct {
	Agent    string             // release binary name, e.g. "kiozc-agent"
	Version  string             // running version
	Binary   string             // the installed binary to replace
	StateDir string             // pending-update marker
	API      string             // platform base URL
	Channel  string             // "stable" (default) or "beta"
	Keys     []ed25519.PublicKey // trusted release keys; none = self-update off
	HTTP     *http.Client
	Logf     func(format string, args ...any)
}

type pending struct {
	From   string    `json:"from"`
	To     string    `json:"to"`
	Starts int       `json:"starts"`
	At     time.Time `json:"at"`
}

func (u *Updater) marker() string { return filepath.Join(u.StateDir, "update-pending.json") }

func (u *Updater) logf(f string, a ...any) {
	if u.Logf != nil {
		u.Logf(f, a...)
	}
}

func Platform() string { return runtime.GOOS + "/" + runtime.GOARCH }

// Guard: call first in the agent's run. An unconfirmed update that already started MaxStarts times without a
// heartbeat is undone: the previous binary goes back and true is returned (exit with ExitRestart to run it).
func (u *Updater) Guard() bool {
	raw, err := os.ReadFile(u.marker())
	if err != nil {
		return false
	}
	var p pending
	if json.Unmarshal(raw, &p) != nil || p.To != u.Version {
		_ = os.Remove(u.marker()) // not about this version (an install over it): nothing to guard
		return false
	}
	p.Starts++
	if p.Starts > MaxStarts {
		_ = os.Remove(u.marker())
		if err := update.Rollback(u.Binary); err != nil {
			u.logf("update %s -> %s never came up; rollback failed: %v", p.From, p.To, err)
			return false
		}
		u.logf("update %s -> %s never came up (%d starts): back to %s", p.From, p.To, p.Starts-1, p.From)
		return true
	}
	b, _ := json.Marshal(p)
	_ = os.WriteFile(u.marker(), b, 0o600)
	return false
}

// Confirm: the new version works (call after its first heartbeat).
func (u *Updater) Confirm() {
	if _, err := os.Stat(u.marker()); err == nil {
		_ = os.Remove(u.marker())
		u.logf("update to %s confirmed", u.Version)
	}
}

type releaseAnswer struct {
	Version  string          `json:"version"`
	Envelope update.Envelope `json:"envelope"`
	Path     string          `json:"path"` // download, under the API
}

// Check: installs the newest signed release when it is newer than this one. Returns the version installed (then
// exit with ExitRestart), or ErrCurrent.
func (u *Updater) Check(ctx context.Context) (string, error) {
	if len(u.Keys) == 0 {
		return "", errors.New("no release keys: self-update is off (set the agent's release keys)")
	}
	if u.HTTP == nil {
		u.HTTP = &http.Client{Timeout: 10 * time.Minute}
	}
	channel := u.Channel
	if channel == "" {
		channel = "stable"
	}
	q := url.Values{"agent": {u.Agent}, "platform": {Platform()}, "channel": {channel}}
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimRight(u.API, "/")+"/api/agents/release?"+q.Encode(), nil)
	res, err := u.HTTP.Do(req)
	if err != nil {
		return "", err
	}
	defer res.Body.Close()
	if res.StatusCode == http.StatusNotFound {
		return "", ErrCurrent // no release with this agent for this platform
	}
	if res.StatusCode != http.StatusOK {
		return "", fmt.Errorf("release: HTTP %d", res.StatusCode)
	}
	var a releaseAnswer
	if err := json.NewDecoder(res.Body).Decode(&a); err != nil {
		return "", err
	}
	m, err := update.Open(a.Envelope, u.Keys)
	if err != nil {
		return "", fmt.Errorf("release refused: %w", err)
	}
	if update.Compare(m.Version, u.Version) <= 0 {
		return "", ErrCurrent
	}
	f, ok := m.Binaries[u.Agent][Platform()]
	if !ok {
		return "", fmt.Errorf("release %s has no %s for %s", m.Version, u.Agent, Platform())
	}
	if !strings.HasPrefix(a.Path, "/api/agents/download/") {
		return "", fmt.Errorf("unexpected download path %q", a.Path)
	}
	tmp := u.Binary + ".new"
	if err := update.Fetch(ctx, u.HTTP, strings.TrimRight(u.API, "/")+a.Path, f.SHA256, tmp, 512<<20); err != nil {
		return "", err
	}
	b, _ := json.Marshal(pending{From: u.Version, To: m.Version, At: time.Now()})
	if err := os.MkdirAll(u.StateDir, 0o700); err != nil {
		return "", err
	}
	if err := os.WriteFile(u.marker(), b, 0o600); err != nil {
		return "", err
	}
	if err := update.Install(u.Binary, tmp); err != nil {
		_ = os.Remove(u.marker())
		return "", err
	}
	u.logf("updated %s -> %s: restarting", u.Version, m.Version)
	return m.Version, nil
}
