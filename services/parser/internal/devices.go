// Device profile resolution: org/team/visibility/model/submodel for a device id.
// PostgresDeviceProfiles (production) reads apps/api's public.devices through
// packages/go-infra/postgres, cached 60s per apps/docs/src/content/docs/engineering/nats-design.md §8; StubDeviceProfiles reads
// the DEVICE_PROFILES JSON file (setups without a database). main.go picks by DATABASE_URL.
package internal

import (
	"encoding/json"

	"fmt"
	pgdir "github.com/zc8-io/zc8/packages/go-infra/postgres"
	"os"
	"sync"
	"time"
)

type DeviceProfile struct {
	Org            string
	Team           string
	Visibility     string // "t" | "o" | "p"
	DeviceModel    string
	DeviceSubmodel string
	Provider       string
	// D79: a reading's data class, per sensor type (pgdir.DeviceProfile.ClassOf); nil = always "iot".
	ClassOf func(sensorType string) string
	// Modbus channel -> the registry sensor wired to it (UC100/UC300); nil = none configured.
	ModbusChannels map[int]pgdir.ChannelSensor
}

type DeviceProfiles interface {
	Lookup(device string) (DeviceProfile, error)
}

type stubProfile struct {
	Org            string `json:"org"`
	Team           string `json:"team"`
	Visibility     string `json:"visibility"`
	DeviceModel    string `json:"device_model"`
	DeviceSubmodel string `json:"device_submodel"`
	Provider       string `json:"provider"`
	DataClass      string `json:"data_class"` // D79; empty = iot
}

// StubDeviceProfiles is a JSON-file-backed DeviceProfiles, cached for 60s per apps/docs/src/content/docs/engineering/nats-design.md
// PROMPT.md §8's "device -> team, vis, profile (Postgres, cache 60s)" -- same TTL, stub source.
type StubDeviceProfiles struct {
	path string

	mu       sync.Mutex
	loadedAt time.Time
	profiles map[string]stubProfile
}

func NewStubDeviceProfiles(path string) *StubDeviceProfiles {
	return &StubDeviceProfiles{path: path}
}

func (s *StubDeviceProfiles) Lookup(device string) (DeviceProfile, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if time.Since(s.loadedAt) > 60*time.Second {
		if err := s.reload(); err != nil {
			return DeviceProfile{}, err
		}
	}
	p, ok := s.profiles[device]
	if !ok {
		return DeviceProfile{}, fmt.Errorf("unknown device %q", device)
	}
	return DeviceProfile{
		Org: p.Org, Team: p.Team, Visibility: p.Visibility,
		DeviceModel: p.DeviceModel, DeviceSubmodel: p.DeviceSubmodel, Provider: p.Provider,
		ClassOf: func(string) string {
			if p.DataClass != "" {
				return p.DataClass
			}
			return "iot"
		},
	}, nil
}

func (s *StubDeviceProfiles) reload() error {
	raw, err := os.ReadFile(s.path)
	if err != nil {
		return fmt.Errorf("read %s: %w", s.path, err)
	}
	var profiles map[string]stubProfile
	if err := json.Unmarshal(raw, &profiles); err != nil {
		return fmt.Errorf("parse %s: %w", s.path, err)
	}
	s.profiles = profiles
	s.loadedAt = time.Now()
	return nil
}

// PostgresDeviceProfiles: DeviceProfiles backed by apps/api's registry. device_model is already
// the merged model_submodel routing key, so DeviceSubmodel is always "" (same as the old stubs).
type PostgresDeviceProfiles struct{ Dir *pgdir.Directory }

func (p PostgresDeviceProfiles) Lookup(device string) (DeviceProfile, error) {
	prof, ok, err := p.Dir.DeviceProfile(device)
	if err != nil {
		return DeviceProfile{}, fmt.Errorf("device %q lookup: %w", device, err)
	}
	if !ok {
		return DeviceProfile{}, fmt.Errorf("unknown device %q", device)
	}
	return DeviceProfile{
		Org: prof.Org, Team: prof.Team, Visibility: prof.Visibility,
		DeviceModel: prof.Model, Provider: prof.Provider, ClassOf: prof.ClassOf, ModbusChannels: prof.ModbusChannels,
	}, nil
}
