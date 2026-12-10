package main

// Step 3 (D84): the platform's configuration for this site -- its org, apps and devices, same ids as the
// platform -- applied to the site's own zc8 through POST {ZC_LOCAL_API_URL}/api/site/apply with
// ZC_LOCAL_TOKEN (the site API's sites.localToken). Sent as received: the site's API checks it. Applied once
// per version; the result goes back as a "config" event. A failed apply (the site's API still starting, down) is
// retried with backoff -- 15 s doubling to 5 min -- for as long as that version is still the desired one.

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
)

type configApplyResult struct {
	OK       bool     `json:"ok"`
	Version  string   `json:"version"`
	Applied  int      `json:"applied"`
	Disabled int      `json:"disabled"`
	Skipped  []string `json:"skipped"`
	Error    string   `json:"error"`
}

func (a *agent) applyConfig(ctx context.Context, raw json.RawMessage) {
	var head struct {
		Version string `json:"version"`
	}
	if len(raw) == 0 || string(raw) == "null" || json.Unmarshal(raw, &head) != nil || head.Version == "" {
		return
	}
	a.configLock.Lock()
	defer a.configLock.Unlock()
	marker := filepath.Join(a.state, "config.version")
	if b, err := os.ReadFile(marker); err == nil && strings.TrimSpace(string(b)) == head.Version {
		return // already applied
	}
	res, err := a.postLocal(ctx, raw)
	ev := map[string]any{"type": "config", "version": head.Version, "ok": err == nil && res.OK}
	if err != nil {
		ev["error"] = err.Error()
		delay := a.nextConfigRetry(head.Version)
		a.log.Warn("config not applied", "version", head.Version, "err", err, "retry_in", delay.String())
		time.AfterFunc(delay, func() {
			a.mu.Lock()
			cur := a.cfg
			a.mu.Unlock()
			if cur != nil && cur.Enabled && configVersion(cur.Config) == head.Version {
				a.applyConfig(ctx, cur.Config)
			}
		})
	} else {
		a.mu.Lock()
		a.configRetry = 0
		a.mu.Unlock()
		ev["applied"], ev["disabled"], ev["skipped"] = res.Applied, res.Disabled, res.Skipped
		_ = os.WriteFile(marker, []byte(head.Version), 0o600)
		a.log.Info("config applied", "version", head.Version, "devices", res.Applied, "disabled", res.Disabled, "skipped", len(res.Skipped))
	}
	a.event(ev)
}

// nextConfigRetry: the wait before retrying this version (doubles per failure, 15 s .. 5 min; resets on a new version).
func (a *agent) nextConfigRetry(version string) time.Duration {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.configRetryVersion != version || a.configRetry == 0 {
		a.configRetryVersion, a.configRetry = version, 15*time.Second
	} else if a.configRetry < 5*time.Minute {
		a.configRetry = min(a.configRetry*2, 5*time.Minute)
	}
	return a.configRetry
}

func configVersion(raw json.RawMessage) string {
	var head struct {
		Version string `json:"version"`
	}
	if json.Unmarshal(raw, &head) != nil {
		return ""
	}
	return head.Version
}

func (a *agent) postLocal(ctx context.Context, raw json.RawMessage) (configApplyResult, error) {
	var res configApplyResult
	token := env("ZC_LOCAL_TOKEN", "")
	if token == "" {
		return res, fmt.Errorf("ZC_LOCAL_TOKEN isn't set: the site's zc8 can't take the platform's configuration")
	}
	ctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(env("ZC_LOCAL_API_URL", "http://api:3333"), "/")+"/api/site/apply", bytes.NewReader(raw))
	req.Header.Set("content-type", "application/json")
	req.Header.Set("authorization", "Bearer "+token)
	r, err := http.DefaultClient.Do(req)
	if err != nil {
		return res, fmt.Errorf("the site's API: %w", err)
	}
	defer r.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	if err := json.Unmarshal(body, &res); err != nil || r.StatusCode != http.StatusOK {
		if res.Error == "" {
			res.Error = strings.TrimSpace(string(body))
		}
		return res, fmt.Errorf("the site's API: %d %s", r.StatusCode, res.Error)
	}
	return res, nil
}
