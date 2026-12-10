package integration

import (
	"context"
	"fmt"
	"sort"
	"strings"

	"github.com/jackc/pgx/v5/pgxpool"
)

// Routes is what one output service receives (apps/docs/src/content/docs/engineering/decisions.md D1): the union of the
// sources of every active profile that routes through it. Compiled from Postgres; all ids are
// 32-hex subject tokens, compared against DecodedPayload's org/team/device directly.
type Routes struct {
	Rules []Rule
	// JetStream filter subjects: its own org's data, plus only the public (`.p.`) data of every
	// other org a source names. One per Grants entry (sorted), kept for fingerprinting.
	Filters []string
	// One consumer per source org, each with a single filter -- the shape services/nats-auth
	// grants a service identity (ServicePermissions there computes the same set from the same
	// tables), so the NATS server can check the filter on consumer creation.
	Grants []Grant
}

type Grant struct {
	Org        string
	PublicOnly bool
	Filter     string
}

// Consumer is the durable name for one grant of one service: out-{service}-{org}.
func (g Grant) Consumer(serviceToken string) string { return "out-" + serviceToken + "-" + g.Org }

type Rule struct {
	Kind        string // organization | team | device_group | device
	SourceOrg   string
	Team        string
	Devices     map[string]bool // device / device_group: the device tokens it covers
	SensorTypes map[string]bool // nil = every sensor type
	CrossOrg    bool            // SourceOrg != the service's org: public data only
}

// Match reports whether one record (sensor type) of a payload is routed to this service.
func (r *Routes) Match(org, team, device, visibility, sensorType string) bool {
	for i := range r.Rules {
		if r.Rules[i].match(org, team, device, visibility, sensorType) {
			return true
		}
	}
	return false
}

func (r *Rule) match(org, team, device, visibility, sensorType string) bool {
	if org != r.SourceOrg {
		return false
	}
	if r.CrossOrg && visibility != "p" {
		return false
	}
	switch r.Kind {
	case "team":
		if team != r.Team {
			return false
		}
	case "device", "device_group":
		if !r.Devices[device] {
			return false
		}
	}
	return r.SensorTypes == nil || r.SensorTypes[sensorType]
}

func token(uuid string) string { return strings.ReplaceAll(strings.ToLower(uuid), "-", "") }

// LoadRoutes compiles the routes of one output service.
func LoadRoutes(ctx context.Context, pool *pgxpool.Pool, serviceID, serviceOrg string) (*Routes, error) {
	rows, err := pool.Query(ctx, `
		select src.kind,
		       src.source_organization_id::text,
		       coalesce(src.team_id::text, ''),
		       coalesce(src.device_id::text, ''),
		       coalesce((select array_agg(st.sensor_type) from transport.integration_profile_source_sensor_types st
		                 where st.source_id = src.id), '{}'),
		       coalesce((select array_agg(g.device_id::text) from public.device_group_devices g
		                 where g.device_group_id = src.device_group_id), '{}')
		from transport.integration_profile_services ps
		join transport.integration_profiles p on p.id = ps.profile_id and p.is_active
		join transport.integration_profile_sources src on src.profile_id = p.id
		where ps.service_id = $1 and ps.is_active and ps.role = 'output'`, serviceID)
	if err != nil {
		return nil, fmt.Errorf("load routes: %w", err)
	}
	defer rows.Close()

	own := token(serviceOrg)
	routes := &Routes{}
	orgs := map[string]bool{} // source org token -> cross-org?
	for rows.Next() {
		var kind, srcOrg, team, device string
		var types, groupDevices []string
		if err := rows.Scan(&kind, &srcOrg, &team, &device, &types, &groupDevices); err != nil {
			return nil, err
		}
		r := Rule{Kind: kind, SourceOrg: token(srcOrg), Team: token(team)}
		r.CrossOrg = r.SourceOrg != own
		if kind == "device" {
			r.Devices = map[string]bool{token(device): true}
		}
		if kind == "device_group" {
			r.Devices = map[string]bool{}
			for _, d := range groupDevices {
				r.Devices[token(d)] = true
			}
		}
		if len(types) > 0 {
			r.SensorTypes = map[string]bool{}
			for _, t := range types {
				r.SensorTypes[t] = true
			}
		}
		routes.Rules = append(routes.Rules, r)
		orgs[r.SourceOrg] = r.CrossOrg
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	for org, cross := range orgs {
		g := Grant{Org: org, PublicOnly: cross, Filter: "data." + org + ".>"}
		if cross {
			g.Filter = "data." + org + ".*.p.>"
		}
		routes.Grants = append(routes.Grants, g)
	}
	sort.Slice(routes.Grants, func(i, j int) bool { return routes.Grants[i].Org < routes.Grants[j].Org })
	for _, g := range routes.Grants {
		routes.Filters = append(routes.Filters, g.Filter)
	}
	return routes, nil
}
