// Package postgres is the one place the Go NATS services read platform identity from Postgres
// (apps/api's schema): device -> org/team/visibility/model (services/parser), device secret
// (services/nats-auth, services/input/upload), user membership (services/nats-auth). It replaces
// the infra/nats-auth-dev stub JSON files; the SQL here is the same data as apps/api's
// public.nats_device_profiles view, but queried by primary key so lookups stay index-backed.
//
// Every id crosses the NATS boundary as a 32-hex subject token (apps/docs/src/content/docs/engineering/nats-design.md §2);
// Postgres' uuid input accepts that form directly ('01a1…'::uuid), and results are converted
// back with Token(). Lookups are cached 60s per key (PROMPT.md §8: "Postgres, cache 60s"),
// including misses, so a flood of bad device logins can't turn into a query flood.
package postgres

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

const cacheTTL = 60 * time.Second

// Token converts a dashed uuid to its 32-hex subject token.
func Token(uuid string) string { return strings.ReplaceAll(strings.ToLower(uuid), "-", "") }

// validToken guards the ::uuid casts below: anything that isn't 32 hex is simply "not found",
// never a query error.
func validToken(s string) bool {
	if len(s) != 32 {
		return false
	}
	for _, c := range s {
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return true
}

type DeviceProfile struct {
	Org        string // subject token
	Team       string // subject token, or "none" for an org-owned device
	Visibility string // "t" | "o" | "p"
	Model      string // merged model_submodel routing key (devices.device_model)
	Provider   string
	// D79 data class: the device's own (overrides everything), else per sensor type from its model,
	// else the model's, else "iot" -- see ClassOf.
	DeviceClass   string
	ModelClass    string
	SensorClasses map[string]string
	// Modbus channels (UC100/UC300 behind an RS-485 bus): channel number -> the registry sensor wired to it
	// (public.device_buses + public.modbus_channels). Decoders can't name a channel; the parser resolves it here.
	ModbusChannels map[int]ChannelSensor
}

// ChannelSensor: what one Modbus channel of a device is.
type ChannelSensor struct {
	SensorType string `json:"t"`
	SensorID   string `json:"id"`
}

// DefaultDataClass is a reading's class when neither the device nor its model says otherwise.
const DefaultDataClass = "iot"

// ClassOf: the data class of one sensor type's readings from this device.
func (p DeviceProfile) ClassOf(sensorType string) string {
	if p.DeviceClass != "" {
		return p.DeviceClass
	}
	if c := p.SensorClasses[sensorType]; c != "" {
		return c
	}
	if p.ModelClass != "" {
		return p.ModelClass
	}
	return DefaultDataClass
}

type DeviceSecret struct {
	Org          string
	Active       bool
	SecretSHA256 string
}

type Membership struct {
	Role  string   // auth.member.role: owner | admin | member
	Teams []string // subject tokens of this user's teams in that org
}

// ServiceIdentity: a transport service's NATS identity (transport.service_credentials) and the
// data it may consume -- one Grant per source org of the active profiles routing through it.
type ServiceIdentity struct {
	Org          string // subject token
	Type         string // service_type, e.g. output.influxdb3
	Active       bool   // service and credential both active
	SecretSHA256 string
	Grants       []Grant
}

type Grant struct {
	Org        string // subject token of the source org
	PublicOnly bool   // another org's data: only its public (`.p.`) subjects
}

type entry[T any] struct {
	at    time.Time
	val   T
	found bool
}

type cache[T any] struct {
	mu sync.Mutex
	m  map[string]entry[T]
}

func (c *cache[T]) get(key string, load func() (T, bool, error)) (T, bool, error) {
	c.mu.Lock()
	if e, ok := c.m[key]; ok && time.Since(e.at) < cacheTTL {
		c.mu.Unlock()
		return e.val, e.found, nil
	}
	c.mu.Unlock()
	v, found, err := load()
	if err != nil {
		var zero T
		return zero, false, err // errors are not cached: next call retries
	}
	c.mu.Lock()
	if c.m == nil {
		c.m = map[string]entry[T]{}
	}
	c.m[key] = entry[T]{at: time.Now(), val: v, found: found}
	c.mu.Unlock()
	return v, found, nil
}

type Directory struct {
	pool        *pgxpool.Pool
	profiles    cache[DeviceProfile]
	secrets     cache[DeviceSecret]
	memberships cache[Membership]
	services    cache[ServiceIdentity]
	shares      cache[string]
	bindings    cache[[]PublicBinding]
	players     cache[DeviceSecret]
	lnsConns    cache[DeviceSecret]
	videoGws    cache[DeviceSecret]
	aircraft    cache[Aircraft]
}

// Aircraft: a DJI aircraft's controller login (drones.aircraft, D54): its org, the controller's
// (gateway) and the aircraft's serial numbers, and the SHA-256 of its zdj1_ token secret.
type Aircraft struct {
	Org          string
	RCSN         string
	AircraftSN   string
	SecretSHA256 string
}

// PublicBinding: one series widget of a public dashboard that shows a (device, sensor_type).
type PublicBinding struct {
	Dashboard  string // subject token
	Widget     int    // index in spec.widgets
	SensorType string
}

// Connect opens a pool against databaseURL (apps/api's DATABASE_URL database).
func Connect(ctx context.Context, databaseURL string) (*Directory, error) {
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		return nil, err
	}
	if err := pool.Ping(ctx); err != nil {
		pool.Close()
		return nil, err
	}
	return &Directory{pool: pool}, nil
}

func (d *Directory) Close() { d.pool.Close() }

func queryCtx() (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.Background(), 5*time.Second)
}

// DeviceProfile: everything services/parser needs to route one device's data.
func (d *Directory) DeviceProfile(device string) (DeviceProfile, bool, error) {
	if !validToken(device) {
		return DeviceProfile{}, false, nil
	}
	return d.profiles.get(device, func() (DeviceProfile, bool, error) {
		ctx, cancel := queryCtx()
		defer cancel()
		var p DeviceProfile
		var channels map[string]ChannelSensor
		err := d.pool.QueryRow(ctx, `
			select replace(d.organization_id::text, '-', ''),
			       coalesce(replace(d.team_id::text, '-', ''), 'none'),
			       case d.visibility when 'team' then 't' when 'public' then 'p' else 'o' end,
			       d.device_model,
			       coalesce(d.metadata->>'provider', d.device_type),
			       coalesce(d.data_class, ''), coalesce(m.data_class, ''),
			       coalesce((select jsonb_object_agg(s.sensor_type, s.data_class) from public.device_model_sensors s
			                 where s.device_model_id = m.id and s.data_class is not null), '{}'::jsonb),
			       coalesce((select jsonb_object_agg(mc.modbus_channel::text, jsonb_build_object('t', se.sensor_type, 'id', se.id::text))
			                 from public.device_buses b
			                 join public.modbus_channels mc on mc.device_bus_id = b.id
			                 join public.sensors se on se.id = mc.sensor_id
			                 where b.device_id = d.id), '{}'::jsonb)
			from public.devices d
			left join public.device_models m on m.code = d.device_model
			where d.id = $1::uuid and d.allow`, device).Scan(&p.Org, &p.Team, &p.Visibility, &p.Model, &p.Provider, &p.DeviceClass, &p.ModelClass, &p.SensorClasses, &channels)
		if errors.Is(err, pgx.ErrNoRows) {
			return DeviceProfile{}, false, nil
		}
		if len(channels) > 0 {
			p.ModbusChannels = make(map[int]ChannelSensor, len(channels))
			for k, v := range channels {
				if n, e := strconv.Atoi(k); e == nil {
					p.ModbusChannels[n] = v
				}
			}
		}
		return p, err == nil, err
	})
}

// DeviceSecret: the stored SHA-256 of a device's NATS secret. Active requires both the device
// (devices.allow) and its credential to be enabled.
func (d *Directory) DeviceSecret(device string) (DeviceSecret, bool, error) {
	if !validToken(device) {
		return DeviceSecret{}, false, nil
	}
	return d.secrets.get(device, func() (DeviceSecret, bool, error) {
		ctx, cancel := queryCtx()
		defer cancel()
		var s DeviceSecret
		err := d.pool.QueryRow(ctx, `
			select replace(d.organization_id::text, '-', ''), (d.allow and c.active), c.secret_sha256
			from public.devices d
			join public.device_credentials c on c.device_id = d.id
			where d.id = $1::uuid`, device).Scan(&s.Org, &s.Active, &s.SecretSHA256)
		if errors.Is(err, pgx.ErrNoRows) {
			return DeviceSecret{}, false, nil
		}
		return s, err == nil, err
	})
}

// PlayerSecret: a paired kiosk player's token hash (kiosk.players.token_sha256, the SHA-256 of
// the secret part of zk1_{player}_{secret}) and its org -- the kiozc-agent identity
// (DECISIONS.md D34). Unpaired/revoked players (no token hash) are not found.
func (d *Directory) PlayerSecret(display string) (DeviceSecret, bool, error) {
	if !validToken(display) {
		return DeviceSecret{}, false, nil
	}
	return d.players.get(display, func() (DeviceSecret, bool, error) {
		ctx, cancel := queryCtx()
		defer cancel()
		var s DeviceSecret
		err := d.pool.QueryRow(ctx, `
			select replace(organization_id::text, '-', ''), true, token_sha256
			from kiosk.players
			where id = $1::uuid and token_sha256 is not null`, display).Scan(&s.Org, &s.Active, &s.SecretSHA256)
		if errors.Is(err, pgx.ErrNoRows) {
			return DeviceSecret{}, false, nil
		}
		return s, err == nil, err
	})
}

// PlayerDashboards: every dashboard a paired player's screens show, directly or through their playlists
// (apps/api src/kiosk/screens.ts playerSpecs), as subject tokens -- what nats-auth lets that player's
// pages subscribe to (pub.{dashboard}.>). Not cached: read once per login.
func (d *Directory) PlayerDashboards(display string) ([]string, error) {
	if !validToken(display) {
		return nil, nil
	}
	ctx, cancel := queryCtx()
	defer cancel()
	rows, err := d.pool.Query(ctx, `
		select distinct replace(x.dashboard_id::text, '-', '') from (
		  select s.dashboard_id from kiosk.screens s where s.player_id = $1::uuid and s.dashboard_id is not null
		  union
		  select i.dashboard_id from kiosk.screens s join kiosk.playlist_items i on i.playlist_id = s.playlist_id
		  where s.player_id = $1::uuid and i.dashboard_id is not null
		) x`, display)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		out = append(out, id)
	}
	return out, rows.Err()
}

// TvAgentSecret: a video gateway's agent token hash (tv.agents.token_hash, was media.gateways, the SHA-256 of the
// secret part of ztv1_{gateway}_{secret}) -- the zctv-agent identity (DECISIONS.md D74). Org is the
// gateway's own (32 hex) or "platform" for a shared gateway; Active = enabled. No token = not found.
func (d *Directory) TvAgentSecret(gateway string) (DeviceSecret, bool, error) {
	if !validToken(gateway) {
		return DeviceSecret{}, false, nil
	}
	return d.videoGws.get(gateway, func() (DeviceSecret, bool, error) {
		ctx, cancel := queryCtx()
		defer cancel()
		var s DeviceSecret
		err := d.pool.QueryRow(ctx, `
			select coalesce(replace(organization_id::text, '-', ''), 'platform'), enabled, token_hash
			from tv.agents
			where id = $1::uuid and token_hash is not null`, gateway).Scan(&s.Org, &s.Active, &s.SecretSHA256)
		if errors.Is(err, pgx.ErrNoRows) {
			return DeviceSecret{}, false, nil
		}
		return s, err == nil, err
	})
}

// LNSConnectionSecret: a network-server connection's MQTT token hash (lns.servers.mqtt_token_sha256,
// the SHA-256 of the zl1_ token's secret part, DECISIONS.md D53) and its org. server is a subject
// token (32 hex). Cached like the other identities, so a rotated token stops working within a minute.
func (d *Directory) LNSConnectionSecret(server string) (DeviceSecret, bool, error) {
	if !validToken(server) {
		return DeviceSecret{}, false, nil
	}
	return d.lnsConns.get(server, func() (DeviceSecret, bool, error) {
		ctx, cancel := queryCtx()
		defer cancel()
		var s DeviceSecret
		err := d.pool.QueryRow(ctx, `
			select replace(organization_id::text, '-', ''), true, mqtt_token_sha256
			from lns.servers
			where id = $1::uuid and mqtt_token_sha256 is not null`, server).Scan(&s.Org, &s.Active, &s.SecretSHA256)
		if errors.Is(err, pgx.ErrNoRows) {
			return DeviceSecret{}, false, nil
		}
		return s, err == nil, err
	})
}

// AircraftLogin: a DJI aircraft's controller login (zdj1_{aircraft}_{secret}, D54). aircraft is a
// subject token (32 hex).
func (d *Directory) AircraftLogin(aircraft string) (Aircraft, bool, error) {
	if !validToken(aircraft) {
		return Aircraft{}, false, nil
	}
	return d.aircraft.get(aircraft, func() (Aircraft, bool, error) {
		ctx, cancel := queryCtx()
		defer cancel()
		var a Aircraft
		err := d.pool.QueryRow(ctx, `
			select replace(organization_id::text, '-', ''), rc_sn, aircraft_sn, mqtt_token_sha256
			from drones.aircraft
			where id = $1::uuid and mqtt_token_sha256 is not null and rc_sn is not null and aircraft_sn is not null`, aircraft).Scan(&a.Org, &a.RCSN, &a.AircraftSN, &a.SecretSHA256)
		if errors.Is(err, pgx.ErrNoRows) {
			return Aircraft{}, false, nil
		}
		return a, err == nil, err
	})
}

// Membership: user's role in org plus their teams there (Better Auth's auth.member /
// auth.team_member). Both arguments are subject tokens.
func (d *Directory) Membership(user, org string) (Membership, bool, error) {
	if !validToken(user) || !validToken(org) {
		return Membership{}, false, nil
	}
	return d.memberships.get(user+"."+org, func() (Membership, bool, error) {
		ctx, cancel := queryCtx()
		defer cancel()
		var m Membership
		err := d.pool.QueryRow(ctx, `
			select m.role,
			       coalesce(array_agg(replace(t.id::text, '-', '')) filter (where t.id is not null), '{}')
			from auth.member m
			left join auth.team_member tm on tm.user_id = m.user_id
			left join auth.team t on t.id = tm.team_id and t.organization_id = m.organization_id
			where m.user_id = $1::uuid and m.organization_id = $2::uuid
			group by m.role`, user, org).Scan(&m.Role, &m.Teams)
		if errors.Is(err, pgx.ErrNoRows) {
			return Membership{}, false, nil
		}
		return m, err == nil, err
	})
}

// ServiceIdentity: credential + grants for one transport service (token = service id as 32 hex).
func (d *Directory) ServiceIdentity(service string) (ServiceIdentity, bool, error) {
	if !validToken(service) {
		return ServiceIdentity{}, false, nil
	}
	return d.services.get(service, func() (ServiceIdentity, bool, error) {
		ctx, cancel := queryCtx()
		defer cancel()
		var si ServiceIdentity
		err := d.pool.QueryRow(ctx, `
			select replace(s.organization_id::text, '-', ''), s.service_type, (s.is_active and c.active), c.secret_sha256
			from transport.services s
			join transport.service_credentials c on c.service_id = s.id
			where s.id = $1::uuid`, service).Scan(&si.Org, &si.Type, &si.Active, &si.SecretSHA256)
		if errors.Is(err, pgx.ErrNoRows) {
			return ServiceIdentity{}, false, nil
		}
		if err != nil {
			return ServiceIdentity{}, false, err
		}
		rows, err := d.pool.Query(ctx, `
			select distinct replace(src.source_organization_id::text, '-', ''),
			       src.source_organization_id <> s.organization_id
			from transport.services s
			join transport.integration_profile_services ps on ps.service_id = s.id and ps.is_active
			join transport.integration_profiles p on p.id = ps.profile_id and p.is_active
			join transport.integration_profile_sources src on src.profile_id = p.id
			where s.id = $1::uuid
			order by 1`, service)
		if err != nil {
			return ServiceIdentity{}, false, err
		}
		defer rows.Close()
		for rows.Next() {
			var g Grant
			if err := rows.Scan(&g.Org, &g.PublicOnly); err != nil {
				return ServiceIdentity{}, false, err
			}
			si.Grants = append(si.Grants, g)
		}
		return si, true, rows.Err()
	})
}

// Share resolves a public share token (the part after zp1_) to its dashboard's subject token:
// kiosk.dashboard_shares by SHA-256, not revoked/expired, dashboard still public.
func (d *Directory) Share(token string) (string, bool, error) {
	if len(token) != 48 {
		return "", false, nil
	}
	sum := sha256.Sum256([]byte(token))
	key := hex.EncodeToString(sum[:])
	return d.shares.get(key, func() (string, bool, error) {
		ctx, cancel := queryCtx()
		defer cancel()
		var dash string
		err := d.pool.QueryRow(ctx, `
			select replace(db.id::text, '-', '')
			from kiosk.dashboard_shares s
			join kiosk.dashboards db on db.id = s.dashboard_id
			where s.token_sha256 = $1 and s.revoked_at is null
			  and (s.expires_at is null or s.expires_at > now()) and db.visibility = 'public'`, key).Scan(&dash)
		if errors.Is(err, pgx.ErrNoRows) {
			return "", false, nil
		}
		return dash, err == nil, err
	})
}

// PublicBindings: every series widget that shows one of this device's sensors on a public dashboard
// or on a dashboard a paired kiosk player shows (D97 live players) -- the parser's pub.{dashboard}.{widget}
// fan-out index (DECISIONS.md D11), cached 60s per device. Only zp1_ share links (their dashboard) and
// players (their screens' dashboards) may subscribe to pub.*.
func (d *Directory) PublicBindings(device string) ([]PublicBinding, error) {
	if !validToken(device) {
		return nil, nil
	}
	b, _, err := d.bindings.get(device, func() ([]PublicBinding, bool, error) {
		ctx, cancel := queryCtx()
		defer cancel()
		rows, err := d.pool.Query(ctx, `
			select replace(db.id::text, '-', ''), (w.ord - 1)::int, s.sensor_type
			from kiosk.dashboards db
			cross join lateral jsonb_array_elements(db.spec -> 'widgets') with ordinality as w(widget, ord)
			cross join lateral jsonb_array_elements_text(w.widget -> 'sensorIds') as sid(id)
			join public.sensors s on s.id = sid.id::uuid
			where (db.visibility = 'public' or db.id in (
			  select s.dashboard_id from kiosk.screens s join kiosk.players p on p.id = s.player_id
			  where p.token_sha256 is not null and s.dashboard_id is not null
			  union
			  select i.dashboard_id from kiosk.screens s join kiosk.players p on p.id = s.player_id
			  join kiosk.playlist_items i on i.playlist_id = s.playlist_id
			  where p.token_sha256 is not null and i.dashboard_id is not null
			)) and w.widget ->> 'type' = 'series' and s.device_id = $1::uuid`, device)
		if err != nil {
			return nil, false, err
		}
		defer rows.Close()
		var out []PublicBinding
		for rows.Next() {
			var pb PublicBinding
			if err := rows.Scan(&pb.Dashboard, &pb.Widget, &pb.SensorType); err != nil {
				return nil, false, err
			}
			out = append(out, pb)
		}
		return out, true, rows.Err()
	})
	return b, err
}

// Site: a managed zc8 install (sites.sites, DECISIONS.md D84), found by the public NKey its zc-agent
// enrolled with. Org and ID are subject tokens (32 hex). Not cached: a disabled site must not sign in
// again, and sites connect rarely.
type Site struct {
	ID     string
	Org    string
	Active bool
}

func (d *Directory) SiteByKey(publicKey string) (Site, bool, error) {
	if len(publicKey) != 56 || publicKey[0] != 'U' {
		return Site{}, false, nil
	}
	ctx, cancel := queryCtx()
	defer cancel()
	var s Site
	err := d.pool.QueryRow(ctx, `
		select replace(id::text, '-', ''), replace(organization_id::text, '-', ''), enabled
		from sites.sites
		where public_key = $1`, publicKey).Scan(&s.ID, &s.Org, &s.Active)
	if errors.Is(err, pgx.ErrNoRows) {
		return Site{}, false, nil
	}
	return s, err == nil, err
}
