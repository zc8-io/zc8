package agent

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	update "github.com/zc8-io/zc8/packages/go-update"
)

func release(t *testing.T, priv ed25519.PrivateKey, version string, bin []byte) update.Envelope {
	sum := sha256.Sum256(bin)
	env, err := update.Sign(update.Manifest{
		Schema: 1, Version: version, Channel: "stable", Protocol: update.Protocol{Min: 1, Max: 1},
		Images:      map[string]string{"api": "ghcr.io/zc8/api@sha256:" + strings.Repeat("a", 64)},
		Binaries:    map[string]map[string]update.File{"kiozc-agent": {Platform(): {URL: "kiozc-agent-" + version, SHA256: hex.EncodeToString(sum[:])}}},
		PublishedAt: time.Now(),
	}, priv)
	if err != nil {
		t.Fatal(err)
	}
	return env
}

func TestSelfUpdate(t *testing.T) {
	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	_, other, _ := ed25519.GenerateKey(rand.Reader)
	newBin := []byte("#!new binary 0.5.0")
	served := newBin
	env := release(t, priv, "0.5.0", newBin)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/api/agents/release" && r.URL.Query().Get("agent") == "kiozc-agent" && r.URL.Query().Get("platform") == Platform():
			_ = json.NewEncoder(w).Encode(map[string]any{"version": "0.5.0", "envelope": env, "path": "/api/agents/download/0.5.0/kiozc-agent/x"})
		case strings.HasPrefix(r.URL.Path, "/api/agents/download/"):
			_, _ = w.Write(served)
		default:
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()

	dir := t.TempDir()
	bin := filepath.Join(dir, "kiozc-agent")
	_ = os.WriteFile(bin, []byte("old 0.4.0"), 0o755)
	u := &Updater{Agent: "kiozc-agent", Version: "0.4.0", Binary: bin, StateDir: dir, API: srv.URL, Keys: []ed25519.PublicKey{pub}}
	ctx := context.Background()

	// not signed by a trusted key: refused, nothing touched
	signedByOther := release(t, other, "0.5.0", newBin)
	good := env
	env = signedByOther
	if _, err := u.Check(ctx); err == nil || !strings.Contains(err.Error(), "refused") {
		t.Fatalf("other key: %v", err)
	}
	env = good
	// a binary that doesn't match the signed SHA-256: refused
	served = []byte("tampered")
	if _, err := u.Check(ctx); err == nil {
		t.Fatal("tampered binary accepted")
	}
	served = newBin
	if b, _ := os.ReadFile(bin); string(b) != "old 0.4.0" {
		t.Fatal("binary changed by a refused update")
	}
	// the real thing
	v, err := u.Check(ctx)
	if err != nil || v != "0.5.0" {
		t.Fatalf("check = %q %v", v, err)
	}
	if b, _ := os.ReadFile(bin); string(b) != string(newBin) {
		t.Fatal("not installed")
	}
	// the new version starts but never heartbeats: back to the previous one after MaxStarts starts
	n := &Updater{Agent: "kiozc-agent", Version: "0.5.0", Binary: bin, StateDir: dir}
	for i := 0; i < MaxStarts; i++ {
		if n.Guard() {
			t.Fatalf("rolled back at start %d", i+1)
		}
	}
	if !n.Guard() {
		t.Fatal("no rollback")
	}
	if b, _ := os.ReadFile(bin); string(b) != "old 0.4.0" {
		t.Fatal("previous binary not restored")
	}
	// updated again, and this time it heartbeats: confirmed, no more guarding
	if _, err := u.Check(ctx); err != nil {
		t.Fatal(err)
	}
	n.Guard()
	n.Confirm()
	for i := 0; i < MaxStarts+1; i++ {
		if n.Guard() {
			t.Fatal("rolled back a confirmed update")
		}
	}
	// already the newest
	if _, err := (&Updater{Agent: "kiozc-agent", Version: "0.5.0", Binary: bin, StateDir: dir, API: srv.URL, Keys: u.Keys}).Check(ctx); !errors.Is(err, ErrCurrent) {
		t.Fatalf("current: %v", err)
	}
}
