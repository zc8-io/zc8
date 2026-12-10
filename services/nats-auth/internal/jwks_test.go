package internal

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"
)

func TestJWKSKeySelectionAndRotation(t *testing.T) {
	pub1, _, _ := ed25519.GenerateKey(rand.Reader)
	pub2, _, _ := ed25519.GenerateKey(rand.Reader)
	var served atomic.Value
	served.Store(map[string]ed25519.PublicKey{"k1": pub1})
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		hits.Add(1)
		var keys []map[string]string
		for kid, k := range served.Load().(map[string]ed25519.PublicKey) {
			keys = append(keys, map[string]string{"kty": "OKP", "crv": "Ed25519", "x": base64.RawURLEncoding.EncodeToString(k), "kid": kid, "use": "sig"})
		}
		keys = append(keys, map[string]string{"kty": "RSA", "kid": "rsa-ignored"})
		_ = json.NewEncoder(w).Encode(map[string]any{"keys": keys})
	}))
	defer srv.Close()

	j := NewJWKS(srv.URL)
	if k, err := j.Key("k1"); err != nil || !k.Equal(pub1) {
		t.Fatalf("k1: %v", err)
	}
	if _, err := j.Key("rsa-ignored"); err == nil {
		t.Fatal("non-Ed25519 key accepted")
	}
	// Rotation: a new kid appears; within the 30s refetch guard it's not fetched yet...
	served.Store(map[string]ed25519.PublicKey{"k1": pub1, "k2": pub2})
	if _, err := j.Key("k2"); err == nil {
		t.Fatal("unknown kid resolved without a refetch")
	}
	// ...and after the guard window it is.
	j.mu.Lock()
	j.lastAttempt = j.lastAttempt.Add(-31 * time.Second)
	j.mu.Unlock()
	if k, err := j.Key("k2"); err != nil || !k.Equal(pub2) {
		t.Fatalf("k2 after refetch: %v", err)
	}
	if hits.Load() != 2 {
		t.Fatalf("fetches = %d, want 2", hits.Load())
	}
}
