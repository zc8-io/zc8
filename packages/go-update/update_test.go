package update

import (
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func release(v string) Manifest {
	m := Manifest{Schema: 1, Version: v, Channel: "stable", Images: map[string]string{"api": "zc8/api@sha256:" + strings.Repeat("a", 64)}}
	m.Protocol.Min, m.Protocol.Max = 1, 1
	return m
}

func TestSignOpen(t *testing.T) {
	pub, priv, _ := ed25519.GenerateKey(nil)
	otherPub, otherPriv, _ := ed25519.GenerateKey(nil)
	env, err := Sign(release("1.2.0"), priv)
	if err != nil {
		t.Fatal(err)
	}
	m, err := Open(env, []ed25519.PublicKey{otherPub, pub})
	if err != nil || m.Version != "1.2.0" {
		t.Fatalf("open: %v %+v", err, m)
	}
	if _, err := Open(env, nil); err == nil {
		t.Error("no keys: accepted")
	}
	if _, err := Open(env, []ed25519.PublicKey{otherPub}); err != ErrUntrusted {
		t.Errorf("untrusted key: %v", err)
	}
	forged, _ := Sign(release("6.6.6"), otherPriv)
	forged.Key = env.Key // claim the trusted key
	if _, err := Open(forged, []ed25519.PublicKey{pub}); err == nil {
		t.Error("forged signature accepted")
	}
	bad := release("1.3.0")
	bad.Images["web"] = "zc8/web:latest"
	if _, err := Sign(bad, priv); err == nil {
		t.Error("unpinned image signed")
	}
}

func TestRotateKeys(t *testing.T) {
	pub, priv, _ := ed25519.GenerateKey(nil)
	next, _, _ := ed25519.GenerateKey(nil)
	env, _ := Sign(Manifest{Schema: 1, Kind: "keys", Keys: []string{KeyString(next)}}, priv)
	keys, err := RotateKeys(env, []ed25519.PublicKey{pub})
	if err != nil || len(keys) != 1 || KeyString(keys[0]) != KeyString(next) {
		t.Fatalf("rotate: %v %v", err, keys)
	}
	if _, err := RotateKeys(env, []ed25519.PublicKey{next}); err == nil {
		t.Error("rotation signed by an untrusted key accepted")
	}
}

func TestCompare(t *testing.T) {
	for _, c := range []struct {
		a, b string
		sign int
	}{{"1.10.0", "1.9.0", 1}, {"1.2.0-rc.1", "1.2.0", -1}, {"2.0.0", "2.0.0", 0}} {
		got := Compare(c.a, c.b)
		if (got > 0) != (c.sign > 0) || (got < 0) != (c.sign < 0) {
			t.Errorf("%s vs %s = %d", c.a, c.b, got)
		}
	}
}

func TestFetchInstallRollback(t *testing.T) {
	body := []byte("new binary")
	sum := sha256.Sum256(body)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.Write(body) }))
	defer srv.Close()
	dir := t.TempDir()
	dl := filepath.Join(dir, "dl")
	if err := Fetch(context.Background(), nil, srv.URL, strings.Repeat("0", 64), dl, 1<<20); err == nil {
		t.Fatal("wrong checksum accepted")
	}
	if _, err := os.Stat(dl); err == nil {
		t.Fatal("a file that failed its checksum was kept")
	}
	if err := Fetch(context.Background(), nil, srv.URL, hex.EncodeToString(sum[:]), dl, 1<<20); err != nil {
		t.Fatal(err)
	}
	bin := filepath.Join(dir, "agent")
	os.WriteFile(bin, []byte("old binary"), 0o755)
	if err := Install(bin, dl); err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(bin); string(b) != "new binary" {
		t.Fatalf("installed %q", b)
	}
	if err := Rollback(bin); err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(bin); string(b) != "old binary" {
		t.Fatalf("rolled back to %q", b)
	}
}
