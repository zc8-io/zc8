// Package integration runs configurable adapters from apps/api's transport tables -- the port of
// zc8's packages/go-integration WorkerManager onto this repo's schema and NATS subjects
// (apps/docs/src/content/docs/engineering/decisions.md D2). One WorkerManager per process and service type: every
// DiscoveryInterval it lists the active transport.services rows of that type, loads each one's
// typed config row and routes, and keeps exactly one running Adapter per row.
//
// Improvement over zc8: an adapter is restarted when its service row, its config row
// (updated_at) or its consumer filter subjects change -- zc8 only reacted to rows appearing or
// disappearing, so edits never took effect. Route changes that keep the same filters (e.g. a
// device added to a group) are swapped in live via SetRoutes, without a restart.
package integration

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

// Entry is one discovered service.
type Entry struct {
	ID      string // uuid
	OrgID   string // uuid
	TeamID  string // uuid or ""
	Name    string
	Type    string
	Version time.Time      // greatest(service.updated_at, config.updated_at)
	Config  map[string]any // the typed config row, by column name (secrets still encrypted)
}

// Token is the service id as a 32-hex subject/consumer-name token.
func (e *Entry) Token() string { return token(e.ID) }

type Adapter interface {
	Start(ctx context.Context) error
	Stop()
	SetRoutes(*Routes)
}

type Factory func(entry Entry, routes *Routes) (Adapter, error)

// configTables is the only source of table names interpolated into SQL (fixed whitelist).
var configTables = map[string]string{
	"input.influxdb3":   "service_input_influxdb3_config",
	"output.mqtt":       "service_output_mqtt_config",
	"output.http-push":  "service_output_httppush_config",
	"output.influxdb3":  "service_output_influxdb3_config",
}

type running struct {
	adapter     Adapter
	fingerprint string
}

type Manager struct {
	Pool              *pgxpool.Pool
	ServiceType       string
	Factory           Factory
	DiscoveryInterval time.Duration
	Logger            *log.Logger

	mu      sync.Mutex
	running map[string]*running
}

func (m *Manager) logf(format string, args ...any) {
	if m.Logger != nil {
		m.Logger.Printf(format, args...)
	} else {
		log.Printf(format, args...)
	}
}

// Run discovers and syncs until ctx is done, then stops every adapter.
func (m *Manager) Run(ctx context.Context) error {
	table, ok := configTables[m.ServiceType]
	if !ok {
		return fmt.Errorf("unknown service type %q", m.ServiceType)
	}
	if m.DiscoveryInterval == 0 {
		m.DiscoveryInterval = 30 * time.Second
	}
	m.running = map[string]*running{}
	defer m.stopAll()

	ticker := time.NewTicker(m.DiscoveryInterval)
	defer ticker.Stop()
	for {
		if err := m.sync(ctx, table); err != nil {
			m.logf("integration[%s]: discovery failed (keeping current adapters): %v", m.ServiceType, err)
		}
		select {
		case <-ctx.Done():
			return nil
		case <-ticker.C:
		}
	}
}

func (m *Manager) sync(ctx context.Context, table string) error {
	qctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	rows, err := m.Pool.Query(qctx, fmt.Sprintf(`
		select s.id::text, s.organization_id::text, coalesce(s.team_id::text, ''), s.name, s.service_type,
		       greatest(s.updated_at, c.updated_at), row_to_json(c)::text
		from transport.services s
		join transport.%s c on c.service_id = s.id
		where s.service_type = $1 and s.is_active`, table), m.ServiceType)
	if err != nil {
		return err
	}
	var entries []Entry
	for rows.Next() {
		var e Entry
		var cfg string
		if err := rows.Scan(&e.ID, &e.OrgID, &e.TeamID, &e.Name, &e.Type, &e.Version, &cfg); err != nil {
			rows.Close()
			return err
		}
		if err := json.Unmarshal([]byte(cfg), &e.Config); err != nil {
			rows.Close()
			return fmt.Errorf("service %s config: %w", e.ID, err)
		}
		entries = append(entries, e)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	seen := map[string]bool{}
	for _, e := range entries {
		seen[e.ID] = true
		routes, err := LoadRoutes(qctx, m.Pool, e.ID, e.OrgID)
		if err != nil {
			m.logf("integration[%s]: service %q: %v", m.ServiceType, e.Name, err)
			continue
		}
		fp := e.Version.UTC().Format(time.RFC3339Nano) + "|" + strings.Join(routes.Filters, ",")
		if cur, ok := m.running[e.ID]; ok {
			if cur.fingerprint == fp {
				cur.adapter.SetRoutes(routes) // membership/filter-preserving changes, live
				continue
			}
			m.logf("integration[%s]: service %q changed, restarting", m.ServiceType, e.Name)
			cur.adapter.Stop()
			delete(m.running, e.ID)
		}
		a, err := m.Factory(e, routes)
		if err != nil {
			m.logf("integration[%s]: service %q: create: %v", m.ServiceType, e.Name, err)
			continue
		}
		if err := a.Start(ctx); err != nil {
			m.logf("integration[%s]: service %q: start: %v", m.ServiceType, e.Name, err)
			continue
		}
		m.running[e.ID] = &running{adapter: a, fingerprint: fp}
		m.logf("integration[%s]: service %q running (filters %v, %d rules)", m.ServiceType, e.Name, routes.Filters, len(routes.Rules))
	}
	for id, cur := range m.running {
		if !seen[id] {
			m.logf("integration[%s]: service %s gone or inactive, stopping", m.ServiceType, id)
			cur.adapter.Stop()
			delete(m.running, id)
		}
	}
	return nil
}

func (m *Manager) stopAll() {
	m.mu.Lock()
	defer m.mu.Unlock()
	for id, cur := range m.running {
		cur.adapter.Stop()
		delete(m.running, id)
	}
}

// Config helpers for adapters (row_to_json gives float64 numbers, bools, strings, nil).
func String(cfg map[string]any, key, def string) string {
	if v, ok := cfg[key].(string); ok {
		return v
	}
	return def
}

func Int(cfg map[string]any, key string, def int) int {
	if v, ok := cfg[key].(float64); ok {
		return int(v)
	}
	return def
}

func Bool(cfg map[string]any, key string, def bool) bool {
	if v, ok := cfg[key].(bool); ok {
		return v
	}
	return def
}
