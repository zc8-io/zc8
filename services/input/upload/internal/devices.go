// Device token verification: "same rule as the callout" (apps/docs/src/content/docs/engineering/nats-design.md §7) --
// SHA-256 + constant-time compare against a devices store, same shape as services/nats-auth/
// internal/identity.go's StubResolver.resolveDevice. GAP (same as nats-auth's and the parser's
// own documented gaps): this is a stub JSON file, not Postgres; duplicated here rather than
// imported because "internal" packages can't cross a module boundary, and both are expected to
// be replaced by the same Postgres devices table eventually -- see apps/docs/src/content/docs/engineering/nats-changes.md.
package internal

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	pgdir "github.com/zc8-io/zc8/packages/go-infra/postgres"
	"os"
	"strings"
	"sync"
	"time"
)

type stubDevice struct {
	Org          string `json:"org"`
	Active       bool   `json:"active"`
	SecretSHA256 string `json:"secret_sha256"`
}

type Devices struct {
	path string
	// pg, when set, replaces the STUB_IDENTITIES file: apps/api's devices + device_credentials
	// via packages/go-infra/postgres (cached 60s there).
	pg *pgdir.Directory

	mu       sync.Mutex
	loadedAt time.Time
	devices  map[string]stubDevice
}

func NewDevices(path string) *Devices {
	return &Devices{path: path}
}

func NewPostgresDevices(dir *pgdir.Directory) *Devices {
	return &Devices{pg: dir}
}

// Verify parses a "zd1_{device}_{secret}" bearer token and checks the secret against the
// device's stored hash, returning the device's org on success.
func (d *Devices) Verify(token string) (deviceID, org string, err error) {
	if !strings.HasPrefix(token, "zd1_") {
		return "", "", fmt.Errorf("not a device token")
	}
	parts := strings.SplitN(token, "_", 3)
	if len(parts) != 3 {
		return "", "", fmt.Errorf("malformed device token")
	}
	deviceID, secret := parts[1], parts[2]

	if d.pg != nil {
		s, ok, err := d.pg.DeviceSecret(deviceID)
		if err != nil {
			return "", "", fmt.Errorf("device lookup: %w", err)
		}
		if !ok || !s.Active || !secretMatches(secret, s.SecretSHA256) {
			return "", "", fmt.Errorf("bad device credentials")
		}
		return deviceID, s.Org, nil
	}

	d.mu.Lock()
	defer d.mu.Unlock()
	if time.Since(d.loadedAt) > 60*time.Second {
		if err := d.reload(); err != nil {
			return "", "", err
		}
	}
	dev, ok := d.devices[deviceID]
	if !ok || !dev.Active {
		return "", "", fmt.Errorf("bad device credentials")
	}
	if !secretMatches(secret, dev.SecretSHA256) {
		return "", "", fmt.Errorf("bad device credentials")
	}
	return deviceID, dev.Org, nil
}

// secretMatches: SHA-256 of the presented secret vs the stored hex digest, constant time.
func secretMatches(secret, wantSHA256Hex string) bool {
	digest := sha256.Sum256([]byte(secret))
	return hmac.Equal([]byte(hex.EncodeToString(digest[:])), []byte(wantSHA256Hex))
}

func (d *Devices) reload() error {
	raw, err := os.ReadFile(d.path)
	if err != nil {
		return fmt.Errorf("read %s: %w", d.path, err)
	}
	var wrapper struct {
		Devices map[string]stubDevice `json:"devices"`
	}
	if err := json.Unmarshal(raw, &wrapper); err != nil {
		return fmt.Errorf("parse %s: %w", d.path, err)
	}
	d.devices = wrapper.Devices
	d.loadedAt = time.Now()
	return nil
}
