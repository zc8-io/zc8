package main

// Applying a release on this site (D84 §6): the SaaS put an approved update in the desired state (inside
// the window, after the canaries). Steps, each reported on site.{id}.evt:
//
//	verify    the envelope's signature against ZC_RELEASE_KEYS (never the SaaS's word), the version, the protocol
//	preflight docker reachable, free disk >= ZC_MIN_FREE_GB, a backup command when the release migrates
//	pull      every image by digest
//	backup    ZC_BACKUP_CMD
//	apply     write the compose override (COMPOSE_DIR/zc-release.yaml; the previous kept as .prev) and `up -d`
//	health    every updated service running (and healthy, if it has a healthcheck) within ZC_HEALTH_TIMEOUT
//	done      or: put the previous override back, `up -d`, report rolled_back (failed if that fails too)
//
// The agent's own service updates last, from a short-lived helper container (it can't recreate itself).
// Migrations are expand/contract (D84 §6), so rolling the images back never needs a database restore.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	update "github.com/zc8-io/zc8/packages/go-update"
)

type updateState struct {
	ID      string `json:"id"`
	Version string `json:"version"`
	State   string `json:"state"` // applying | self | done | failed | rolled_back
	Step    string `json:"step"`
	Error   string `json:"error,omitempty"`
}

func (a *agent) saveUpdate(u *updateState) {
	b, _ := json.Marshal(u)
	_ = os.WriteFile(filepath.Join(a.state, "update.json"), b, 0o600)
}

func (a *agent) loadUpdate() *updateState {
	var u updateState
	b, err := os.ReadFile(filepath.Join(a.state, "update.json"))
	if err != nil || json.Unmarshal(b, &u) != nil {
		return nil
	}
	return &u
}

func (a *agent) report(u *updateState, state, step string, ok bool, detail string) {
	u.State, u.Step = state, step
	if !ok {
		u.Error = detail
	}
	a.saveUpdate(u)
	a.mu.Lock()
	if state == "applying" || state == "self" {
		a.applying = u
	} else {
		a.applying = nil
	}
	a.mu.Unlock()
	ev := state
	if state == "self" {
		ev = "applying"
	}
	a.event(map[string]any{"type": "update", "id": u.ID, "state": ev, "step": step, "ok": ok, "detail": detail})
	a.log.Info("update", "id", u.ID, "version", u.Version, "state", state, "step", step, "ok", ok, "detail", detail)
}

// resumeUpdate: on start, finish what a previous run left. "self" = we were replacing ourselves: done.
// "applying" = the agent died mid-update: roll back to the kept override.
func (a *agent) resumeUpdate(ctx context.Context) {
	u := a.loadUpdate()
	if u == nil {
		return
	}
	switch u.State {
	case "self":
		a.pendingReport = func() { a.report(u, "done", "agent updated", true, "") }
	case "applying":
		a.pendingReport = func() {
			if err := a.restorePrevious(ctx); err != nil {
				a.report(u, "failed", "rollback", false, "the agent stopped during the update and rolling back failed: "+err.Error())
				return
			}
			a.report(u, "rolled_back", "rollback", false, "the agent stopped during the update; rolled back")
		}
	}
}

func composeDir() string { return env("COMPOSE_DIR", "/site") }

func overridePath() string { return filepath.Join(composeDir(), "zc-release.yaml") }

func composeArgs(extra ...string) []string {
	args := []string{"compose", "--project-directory", composeDir()}
	if p := env("COMPOSE_PROJECT", ""); p != "" {
		args = append(args, "-p", p)
	}
	for _, f := range strings.Split(env("COMPOSE_FILES", "compose.yaml"), ":") {
		if f = strings.TrimSpace(f); f != "" {
			args = append(args, "-f", filepath.Join(composeDir(), f))
		}
	}
	if _, err := os.Stat(overridePath()); err == nil {
		args = append(args, "-f", overridePath())
	}
	return append(args, extra...)
}

func runDocker(ctx context.Context, args ...string) (string, error) {
	out, err := exec.CommandContext(ctx, "docker", args...).CombinedOutput()
	s := strings.TrimSpace(string(out))
	if len(s) > 3000 {
		s = s[len(s)-3000:]
	}
	if err != nil {
		return s, fmt.Errorf("docker %s: %w: %s", strings.Join(args[:min(len(args), 4)], " "), err, s)
	}
	return s, nil
}

func overrideYAML(images map[string]string) string {
	names := make([]string, 0, len(images))
	for s := range images {
		names = append(names, s)
	}
	sort.Strings(names)
	var b strings.Builder
	b.WriteString("# Written by zc-agent (D84): the images of the release applied last. Do not edit.\nservices:\n")
	if len(names) == 0 {
		b.WriteString("  {}\n")
	}
	for _, s := range names {
		fmt.Fprintf(&b, "  %s:\n    image: %s\n", s, images[s])
	}
	return b.String()
}

func (a *agent) apply(ctx context.Context, d *desired) {
	if !a.applyLock.TryLock() {
		return // one at a time; the desired state is re-sent after it finishes
	}
	defer a.applyLock.Unlock()
	up := d.Update
	if prev := a.loadUpdate(); prev != nil && prev.ID == up.ID && prev.State != "applying" {
		return // already handled (a resent desired state)
	}
	u := &updateState{ID: up.ID, Version: up.Version}

	// verify
	a.report(u, "applying", "verify", true, "")
	m, err := update.Open(up.Envelope, a.keys)
	if err != nil {
		a.report(u, "failed", "verify", false, err.Error())
		return
	}
	if m.Version != up.Version {
		a.report(u, "failed", "verify", false, fmt.Sprintf("the signed manifest is %s, not %s", m.Version, up.Version))
		return
	}
	if m.Protocol.Min > d.Protocol.Max {
		a.report(u, "failed", "verify", false, fmt.Sprintf("the release needs platform protocol %d; the platform speaks up to %d", m.Protocol.Min, d.Protocol.Max))
		return
	}
	// preflight
	a.report(u, "applying", "preflight", true, "")
	if !a.docker.ok {
		a.report(u, "failed", "preflight", false, "the docker socket isn't reachable (DOCKER_SOCK, COMPOSE_PROJECT)")
		return
	}
	minFree, _ := strconv.ParseFloat(env("ZC_MIN_FREE_GB", "2"), 64)
	if free, ok := hostStats(composeDir())["diskFreeGB"].(float64); ok && free < minFree {
		a.report(u, "failed", "preflight", false, fmt.Sprintf("only %.1f GB free (ZC_MIN_FREE_GB=%.0f)", free, minFree))
		return
	}
	if m.Migrations && env("ZC_BACKUP_CMD", "") == "" && env("ZC_ALLOW_NO_BACKUP", "") != "true" {
		a.report(u, "failed", "preflight", false, "the release migrates the database and this site has no backup command (ZC_BACKUP_CMD)")
		return
	}
	self := env("ZC_AGENT_SERVICE", "zc-agent")
	running := map[string]bool{}
	for _, c := range a.docker.components() {
		running[c.Service] = true
	}
	images := map[string]string{} // only services this site runs
	for svc, ref := range m.Images {
		if running[svc] {
			images[svc] = ref
		}
	}
	if len(images) == 0 {
		a.report(u, "failed", "preflight", false, "none of the release's services run on this site (COMPOSE_PROJECT?)")
		return
	}
	// pull
	a.report(u, "applying", "pull", true, "")
	pctx, cancel := context.WithTimeout(ctx, 30*time.Minute)
	for _, ref := range images {
		if err := a.docker.pull(pctx, ref); err != nil {
			cancel()
			a.report(u, "failed", "pull", false, err.Error())
			return
		}
	}
	cancel()
	// backup
	if env("ZC_BACKUP_CMD", "") != "" {
		a.report(u, "applying", "backup", true, "")
		if out, err := a.backup(ctx); err != nil {
			a.report(u, "failed", "backup", false, err.Error()+"\n"+out)
			return
		}
	}
	// apply (everything but the agent itself)
	a.report(u, "applying", "apply", true, "")
	cur, _ := os.ReadFile(overridePath())
	if len(cur) > 0 {
		if err := os.WriteFile(overridePath()+".prev", cur, 0o644); err != nil {
			a.report(u, "failed", "apply", false, err.Error())
			return
		}
	} else {
		_ = os.Remove(overridePath() + ".prev")
	}
	if err := os.WriteFile(overridePath(), []byte(overrideYAML(images)), 0o644); err != nil {
		a.report(u, "failed", "apply", false, err.Error())
		return
	}
	var services []string
	for svc := range images {
		if svc != self {
			services = append(services, svc)
		}
	}
	sort.Strings(services)
	actx, cancel := context.WithTimeout(ctx, 15*time.Minute)
	defer cancel()
	if len(services) > 0 {
		if _, err := runDocker(actx, composeArgs(append([]string{"up", "-d", "--no-deps"}, services...)...)...); err != nil {
			a.rollback(ctx, u, "apply", err.Error())
			return
		}
		// health
		a.report(u, "applying", "health", true, "")
		if err := a.waitHealthy(ctx, services); err != nil {
			a.rollback(ctx, u, "health", err.Error())
			return
		}
	}
	b, _ := json.Marshal(releaseFile{Version: m.Version, Images: images, At: time.Now().UTC()})
	_ = os.WriteFile(filepath.Join(a.state, "release.json"), b, 0o600)
	_ = os.Remove(overridePath() + ".prev")
	if ref, ok := images[self]; ok {
		// the agent last: a helper container runs `compose up -d` for it (this process is replaced)
		a.report(u, "self", "agent", true, "")
		args := append([]string{"run", "--rm", "-d", "-v", env("DOCKER_SOCK", "/var/run/docker.sock") + ":/var/run/docker.sock", "-v", composeDir() + ":" + composeDir(), "--entrypoint", "docker", ref}, composeArgs("up", "-d", "--no-deps", self)...)
		if out, err := runDocker(ctx, args...); err != nil {
			a.report(u, "done", "agent", true, "updated; the agent itself wasn't replaced: "+err.Error()+" "+out)
		}
		return
	}
	a.report(u, "done", "done", true, "")
	a.beat()
}

func (a *agent) waitHealthy(ctx context.Context, services []string) error {
	timeout, err := time.ParseDuration(env("ZC_HEALTH_TIMEOUT", "3m"))
	if err != nil {
		timeout = 3 * time.Minute
	}
	deadline := time.Now().Add(timeout)
	grace := time.Now().Add(30 * time.Second)
	want := map[string]bool{}
	for _, s := range services {
		want[s] = true
	}
	for {
		var bad []string
		seen := map[string]bool{}
		for _, c := range a.docker.components() {
			if !want[c.Service] {
				continue
			}
			seen[c.Service] = true
			if c.State != "running" || c.Health == "unhealthy" || c.Health == "starting" {
				bad = append(bad, fmt.Sprintf("%s: %s %s", c.Name, c.State, c.Health))
			}
		}
		for s := range want {
			if !seen[s] {
				bad = append(bad, s+": no container")
			}
		}
		if len(bad) == 0 && time.Now().After(grace) {
			return nil // stayed up through the grace period
		}
		if time.Now().After(deadline) {
			return errors.New("not healthy in time: " + strings.Join(bad, "; "))
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(5 * time.Second):
		}
	}
}

func (a *agent) restorePrevious(ctx context.Context) error {
	prev, err := os.ReadFile(overridePath() + ".prev")
	if err == nil {
		err = os.WriteFile(overridePath(), prev, 0o644)
	} else if os.IsNotExist(err) {
		err = os.Remove(overridePath()) // there was no override before: back to the compose files' images
		if os.IsNotExist(err) {
			err = nil
		}
	}
	if err != nil {
		return err
	}
	rctx, cancel := context.WithTimeout(ctx, 15*time.Minute)
	defer cancel()
	_, err = runDocker(rctx, composeArgs("up", "-d")...)
	return err
}

func (a *agent) rollback(ctx context.Context, u *updateState, step, why string) {
	a.report(u, "applying", "rollback", false, step+": "+why)
	if err := a.restorePrevious(ctx); err != nil {
		a.report(u, "failed", "rollback", false, step+": "+why+"; rolling back failed too: "+err.Error())
		return
	}
	a.report(u, "rolled_back", step, false, why)
}
