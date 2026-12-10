package main

// Remote update (DECISIONS.md D77; command "update"). zc8 sends {version, sha256, path}: the agent
// downloads {ZC8_API_URL}{path} with its own token (apps/api proxies the release file named in its
// release manifest), checks the SHA-256, keeps it in STATE_DIR (a small volume) and restarts into it.
// On every start the agent runs the newest of: itself (the image's binary) or a kept one -- so a newer
// image still wins over an older kept binary, and a kept update survives container restarts.

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"
)

type updateArgs struct {
	Version string `json:"version"`
	SHA256  string `json:"sha256"`
	Path    string `json:"path"`
}

var verRe = regexp.MustCompile(`^\d+\.\d+\.\d+$`)

// newer: is a (x.y.z) newer than b?
func newer(a, b string) bool {
	pa, pb := strings.Split(a, "."), strings.Split(b, ".")
	for i := 0; i < 3; i++ {
		x, _ := strconv.Atoi(pa[i])
		y, _ := strconv.Atoi(pb[i])
		if x != y {
			return x > y
		}
	}
	return false
}

func stateDir() string { return env("STATE_DIR", "/var/lib/zctv-agent") }

func keptPath(v string) string { return filepath.Join(stateDir(), "zctv-agent-"+v) }

func fileSHA(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// download fetches, verifies and keeps one version; returns its path.
func download(ctx context.Context, api, token string, a updateArgs) (string, error) {
	if !verRe.MatchString(a.Version) || len(a.SHA256) != 64 || !strings.HasPrefix(a.Path, "/api/") {
		return "", fmt.Errorf("bad update arguments")
	}
	if err := os.MkdirAll(stateDir(), 0o755); err != nil {
		return "", fmt.Errorf("no writable STATE_DIR %s (mount a volume there): %w", stateDir(), err)
	}
	req, _ := http.NewRequestWithContext(ctx, "GET", api+a.Path, nil)
	req.Header.Set("Authorization", "Bearer "+token)
	res, err := (&http.Client{Timeout: 5 * time.Minute}).Do(req)
	if err != nil {
		return "", err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return "", fmt.Errorf("download: %d", res.StatusCode)
	}
	tmp := keptPath(a.Version) + ".part"
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o755)
	if err != nil {
		return "", err
	}
	h := sha256.New()
	_, err = io.Copy(io.MultiWriter(f, h), io.LimitReader(res.Body, 100<<20))
	f.Close()
	if err != nil {
		os.Remove(tmp)
		return "", err
	}
	if got := hex.EncodeToString(h.Sum(nil)); got != strings.ToLower(a.SHA256) {
		os.Remove(tmp)
		return "", fmt.Errorf("checksum mismatch: the release file isn't the one the manifest names")
	}
	final := keptPath(a.Version)
	if err := os.Rename(tmp, final); err != nil {
		return "", err
	}
	if err := os.WriteFile(final+".sha256", []byte(strings.ToLower(a.SHA256)), 0o644); err != nil {
		return "", err
	}
	// keep only this one
	old, _ := filepath.Glob(filepath.Join(stateDir(), "zctv-agent-*"))
	for _, p := range old {
		if !strings.HasPrefix(p, final) {
			os.Remove(p)
		}
	}
	return final, nil
}

// runKept: at start, exec a kept binary newer than this one (checksum re-verified). Returns only when
// there is none (or it can't run): then this binary carries on.
func runKept() {
	if os.Getenv("ZCTV_KEPT") == "1" {
		return // we are the kept binary
	}
	matches, _ := filepath.Glob(filepath.Join(stateDir(), "zctv-agent-*"))
	best := ""
	for _, p := range matches {
		v := strings.TrimPrefix(filepath.Base(p), "zctv-agent-")
		if !verRe.MatchString(v) || !newer(v, version) || (best != "" && !newer(v, strings.TrimPrefix(filepath.Base(best), "zctv-agent-"))) {
			continue
		}
		want, err := os.ReadFile(p + ".sha256")
		if got, herr := fileSHA(p); err != nil || herr != nil || got != strings.TrimSpace(string(want)) {
			continue
		}
		best = p
	}
	if best == "" {
		return
	}
	_ = syscall.Exec(best, append([]string{best}, os.Args[1:]...), append(os.Environ(), "ZCTV_KEPT=1"))
}

// restartInto: exec the new binary in place of this process (same PID, so the container keeps running).
func restartInto(path string) error {
	return syscall.Exec(path, append([]string{path}, os.Args[1:]...), append(os.Environ(), "ZCTV_KEPT=1"))
}

// armVariant: "v7" on 32-bit ARM builds (GOARM is fixed at build time; release.sh builds v7), "" elsewhere.
func armVariant() string {
	if runtime.GOARCH == "arm" {
		return "v7"
	}
	return ""
}
