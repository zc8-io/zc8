// Package update: signed releases for zc8 sites and agents (DECISIONS.md D84; apps/docs engineering/sites.md).
//
// A release is a manifest (JSON) signed with an offline Ed25519 key by tools/zc-release. The signed form is
// an Envelope: the exact manifest bytes (base64), the signature (base64) and the signer's public key
// (base64). Nothing in a site or an agent runs a release unless Open accepts it against the keys that site
// or agent carries -- the SaaS can't make one run anything unsigned, even if its database is changed.
//
// Keys rotate with a signed key list (kind "keys") signed by a key the agent already trusts (RotateKeys).
// Binaries (agents) are downloaded, checked against the manifest's SHA-256 and installed with the previous
// one kept for rollback (binary.go).
package update

import (
	"bytes"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// Envelope: what is published, stored and sent to sites. Manifest = the signed bytes, base64.
type Envelope struct {
	Manifest string `json:"manifest"`
	Sig      string `json:"sig"`
	Key      string `json:"key"`
}

type File struct {
	URL    string `json:"url"`
	SHA256 string `json:"sha256"`
}

// Manifest schema 1. Images: compose service -> image@sha256:digest. Binaries: agent -> "os/arch" -> file
// (url relative to where the manifest is served). Protocol: the site-protocol range the release speaks.
type Manifest struct {
	Schema      int                        `json:"schema"`
	Kind        string                     `json:"kind,omitempty"` // "" = release, "keys" = key rotation
	Version     string                     `json:"version"`
	Channel     string                     `json:"channel"`
	Protocol    Protocol                   `json:"protocol"`
	Migrations  bool                       `json:"migrations"`
	Notes       string                     `json:"notes,omitempty"`
	Images      map[string]string          `json:"images"`
	Binaries    map[string]map[string]File `json:"binaries,omitempty"`
	Keys        []string                   `json:"keys,omitempty"` // kind "keys": the new trusted key list
	PublishedAt time.Time                  `json:"publishedAt"`
}

var (
	semverRe  = regexp.MustCompile(`^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$`)
	digestRe  = regexp.MustCompile(`^[a-z0-9][a-z0-9._/:-]*@sha256:[0-9a-f]{64}$`)
	serviceRe = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]*$`)
	platRe    = regexp.MustCompile(`^[a-z0-9]+/[a-z0-9]+$`)
	hexRe     = regexp.MustCompile(`^[0-9a-f]{64}$`)
)

func decodeB64(s string) ([]byte, error) {
	s = strings.TrimSpace(s)
	if b, err := base64.StdEncoding.DecodeString(s); err == nil {
		return b, nil
	}
	return base64.RawURLEncoding.DecodeString(strings.TrimRight(s, "="))
}

// ParseKeys: base64 Ed25519 public keys separated by commas, spaces or newlines. Malformed ones are errors.
func ParseKeys(s string) ([]ed25519.PublicKey, error) {
	var out []ed25519.PublicKey
	for _, f := range strings.FieldsFunc(s, func(r rune) bool { return r == ',' || r == ' ' || r == '\n' || r == '\r' || r == '\t' }) {
		b, err := decodeB64(f)
		if err != nil || len(b) != ed25519.PublicKeySize {
			return nil, fmt.Errorf("release key %q isn't a base64 Ed25519 public key", f)
		}
		out = append(out, ed25519.PublicKey(b))
	}
	return out, nil
}

func KeyString(k ed25519.PublicKey) string { return base64.StdEncoding.EncodeToString(k) }

// Sign: tools/zc-release. The manifest is signed exactly as marshaled here.
func Sign(m Manifest, priv ed25519.PrivateKey) (Envelope, error) {
	if m.Kind == "" {
		if err := m.Check(); err != nil {
			return Envelope{}, err
		}
	}
	b, err := json.MarshalIndent(m, "", "  ")
	if err != nil {
		return Envelope{}, err
	}
	return Envelope{
		Manifest: base64.StdEncoding.EncodeToString(b),
		Sig:      base64.StdEncoding.EncodeToString(ed25519.Sign(priv, b)),
		Key:      KeyString(priv.Public().(ed25519.PublicKey)),
	}, nil
}

var ErrUntrusted = errors.New("signed with a key this site doesn't trust")

// Open verifies an envelope against trusted keys and returns its manifest.
func Open(env Envelope, trusted []ed25519.PublicKey) (Manifest, error) {
	var m Manifest
	if len(trusted) == 0 {
		return m, errors.New("no release keys configured: refusing every release")
	}
	key, err := decodeB64(env.Key)
	if err != nil || len(key) != ed25519.PublicKeySize {
		return m, errors.New("malformed envelope key")
	}
	ok := false
	for _, k := range trusted {
		if bytes.Equal(k, key) {
			ok = true
			break
		}
	}
	if !ok {
		return m, ErrUntrusted
	}
	body, err := decodeB64(env.Manifest)
	if err != nil {
		return m, errors.New("malformed manifest encoding")
	}
	sig, err := decodeB64(env.Sig)
	if err != nil || len(sig) != ed25519.SignatureSize || !ed25519.Verify(ed25519.PublicKey(key), body, sig) {
		return m, errors.New("bad signature")
	}
	if err := json.Unmarshal(body, &m); err != nil {
		return m, fmt.Errorf("manifest: %w", err)
	}
	if m.Kind == "" {
		if err := m.Check(); err != nil {
			return m, err
		}
	}
	return m, nil
}

// RotateKeys: a signed key list (kind "keys") from a currently trusted key replaces the trusted keys.
func RotateKeys(env Envelope, trusted []ed25519.PublicKey) ([]ed25519.PublicKey, error) {
	m, err := Open(env, trusted)
	if err != nil {
		return nil, err
	}
	if m.Kind != "keys" || len(m.Keys) == 0 {
		return nil, errors.New("not a key rotation")
	}
	return ParseKeys(strings.Join(m.Keys, ","))
}

// Check: the manifest is well formed (every image pinned by digest, every file with a SHA-256).
func (m Manifest) Check() error {
	if m.Schema != 1 {
		return fmt.Errorf("unknown manifest schema %d", m.Schema)
	}
	if !semverRe.MatchString(m.Version) {
		return errors.New("version must be semver (1.2.3)")
	}
	if m.Channel != "stable" && m.Channel != "beta" {
		return errors.New("channel must be stable or beta")
	}
	if m.Protocol.Min < 1 || m.Protocol.Min > m.Protocol.Max {
		return errors.New("bad protocol range")
	}
	if len(m.Images) == 0 {
		return errors.New("no images")
	}
	for svc, ref := range m.Images {
		if !serviceRe.MatchString(svc) || !digestRe.MatchString(ref) {
			return fmt.Errorf("image %s must be pinned by digest (name@sha256:...)", svc)
		}
	}
	for agent, files := range m.Binaries {
		for p, f := range files {
			if !serviceRe.MatchString(agent) || !platRe.MatchString(p) || f.URL == "" || !hexRe.MatchString(f.SHA256) {
				return fmt.Errorf("binary %s %s is malformed", agent, p)
			}
		}
	}
	return nil
}

// Compare semver strings: <0, 0, >0. Pre-releases sort before their release.
func Compare(a, b string) int {
	x, y := semverRe.FindStringSubmatch(a), semverRe.FindStringSubmatch(b)
	if x == nil || y == nil {
		return strings.Compare(a, b)
	}
	for i := 1; i <= 3; i++ {
		p, _ := strconv.Atoi(x[i])
		q, _ := strconv.Atoi(y[i])
		if p != q {
			return p - q
		}
	}
	switch {
	case x[4] == "" && y[4] != "":
		return 1
	case x[4] != "" && y[4] == "":
		return -1
	}
	return strings.Compare(x[4], y[4])
}

type Protocol struct {
	Min int `json:"min"`
	Max int `json:"max"`
}
