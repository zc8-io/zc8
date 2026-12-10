package internal

import (
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"sync"
	"time"
)

// KeySource yields the Better Auth / apps/api public key that verifies a member JWT
// (apps/docs/src/content/docs/engineering/decisions.md D12). kid is the JWT header's key id ("" when absent).
type KeySource interface {
	Key(kid string) (ed25519.PublicKey, error)
}

// PEMKey: one fixed key from a PEM file (grants_test.go fixtures, setups without the API).
type PEMKey struct{ pub ed25519.PublicKey }

func NewPEMKey(path string) (*PEMKey, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("read %s: %w", path, err)
	}
	pub, err := parseEd25519PublicKeyPEM(raw)
	if err != nil {
		return nil, err
	}
	return &PEMKey{pub: pub}, nil
}

func (p *PEMKey) Key(string) (ed25519.PublicKey, error) { return p.pub, nil }

// JWKS: apps/api's /api/.well-known/jwks.json, keys selected by kid. Refreshed every 10 min; an
// unknown kid triggers at most one refetch per 30s (key rotation without a restart, without
// letting junk kids turn into a request flood). Only Ed25519 (OKP) keys are accepted.
type JWKS struct {
	url    string
	client *http.Client

	mu          sync.Mutex
	keys        map[string]ed25519.PublicKey
	fetchedAt   time.Time
	lastAttempt time.Time
}

func NewJWKS(url string) *JWKS {
	return &JWKS{url: url, client: &http.Client{Timeout: 5 * time.Second}}
}

func (j *JWKS) Key(kid string) (ed25519.PublicKey, error) {
	j.mu.Lock()
	defer j.mu.Unlock()
	stale := time.Since(j.fetchedAt) > 10*time.Minute
	_, known := j.keys[kid]
	if (stale || !known) && time.Since(j.lastAttempt) > 30*time.Second {
		j.lastAttempt = time.Now()
		if err := j.fetch(); err != nil && j.keys == nil {
			return nil, fmt.Errorf("jwks: %w", err)
		}
	}
	if kid == "" && len(j.keys) == 1 {
		for _, k := range j.keys {
			return k, nil
		}
	}
	k, ok := j.keys[kid]
	if !ok {
		return nil, fmt.Errorf("jwks: unknown kid %q", kid)
	}
	return k, nil
}

func (j *JWKS) fetch() error {
	resp, err := j.client.Get(j.url)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("%s: %s", j.url, resp.Status)
	}
	var doc struct {
		Keys []struct {
			Kty, Crv, X, Kid, Use string
		} `json:"keys"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&doc); err != nil {
		return err
	}
	keys := map[string]ed25519.PublicKey{}
	for _, k := range doc.Keys {
		if k.Kty != "OKP" || k.Crv != "Ed25519" || (k.Use != "" && k.Use != "sig") {
			continue
		}
		x, err := base64.RawURLEncoding.DecodeString(k.X)
		if err != nil || len(x) != ed25519.PublicKeySize {
			continue
		}
		keys[k.Kid] = ed25519.PublicKey(x)
	}
	if len(keys) == 0 {
		return fmt.Errorf("%s: no usable Ed25519 keys", j.url)
	}
	j.keys, j.fetchedAt = keys, time.Now()
	return nil
}

// FirstOf tries each source in order: JWKS first, the PEM file as the transition fallback when the
// API is unreachable (local stacks where apps/api isn't running).
type FirstOf []KeySource

func (f FirstOf) Key(kid string) (ed25519.PublicKey, error) {
	var lastErr error
	for _, s := range f {
		k, err := s.Key(kid)
		if err == nil {
			return k, nil
		}
		lastErr = err
	}
	return nil, lastErr
}
