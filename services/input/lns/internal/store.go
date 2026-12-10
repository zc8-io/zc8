package internal

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Store: apps/api's lns.* tables (DECISIONS.md D30/D31). This service is platform-wide, so it uses
// the owner role (no RLS), and every write is keyed by server id + DevEUI.
type Store struct{ Pool *pgxpool.Pool }

type Server struct {
	ID             string
	OrgID          string
	Name           string
	MQTTURL        string
	MQTTUsername   string
	MQTTPassword   string // encrypted (v1:...), opened by the caller
	MQTTTopic      string
	ForwardUplinks bool
	Provider       string // chirpstackv4 | thingpark (D53): how its messages are parsed
	MQTTAuth       string // password | certificates (D53: one TLS connection per application)
}

// AppCert: one application's MQTT client certificate (mqtt_auth = certificates, D53). KeyEnc is
// encrypted with SECRETS_KEY (opened by the caller).
type AppCert struct {
	ExternalID string
	Name       string
	Cert       string
	KeyEnc     string
	CA         string
}

// AppCerts: the server's applications that have a certificate.
func (s Store) AppCerts(ctx context.Context, serverID string) ([]AppCert, error) {
	rows, err := s.Pool.Query(ctx, `select external_id, name, mqtt_cert, mqtt_key_enc, coalesce(mqtt_ca,'')
		from lns.applications where server_id = $1 and mqtt_cert is not null and mqtt_key_enc is not null order by external_id`, serverID)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (AppCert, error) {
		var a AppCert
		err := r.Scan(&a.ExternalID, &a.Name, &a.Cert, &a.KeyEnc, &a.CA)
		return a, err
	})
}

// AppConnStatus records what the certificate connection of one application last did: errText ""
// = connected now.
func (s Store) AppConnStatus(ctx context.Context, serverID, externalID, errText string) error {
	if errText == "" {
		_, err := s.Pool.Exec(ctx, `update lns.applications set mqtt_seen_at = now(), mqtt_conn_error = null where server_id = $1 and external_id = $2`, serverID, externalID)
		return err
	}
	_, err := s.Pool.Exec(ctx, `update lns.applications set mqtt_conn_error = $3 where server_id = $1 and external_id = $2`, serverID, externalID, errText)
	return err
}

// ServerConnStatus: the same for a server-level connection (one MQTT login for the whole server).
func (s Store) ServerConnStatus(ctx context.Context, serverID, errText string) error {
	if errText == "" {
		_, err := s.Pool.Exec(ctx, `update lns.servers set mqtt_seen_at = now(), mqtt_conn_error = null where id = $1`, serverID)
		return err
	}
	_, err := s.Pool.Exec(ctx, `update lns.servers set mqtt_conn_error = $2 where id = $1`, serverID, errText)
	return err
}

func (s Store) Servers(ctx context.Context) ([]Server, error) {
	rows, err := s.Pool.Query(ctx, `select id::text, organization_id::text, name, mqtt_url, coalesce(mqtt_username,''), coalesce(mqtt_password_enc,''), mqtt_topic, forward_uplinks, provider, mqtt_auth
		from lns.servers where mqtt_url is not null and mqtt_url <> '' order by id`)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (Server, error) {
		var v Server
		err := r.Scan(&v.ID, &v.OrgID, &v.Name, &v.MQTTURL, &v.MQTTUsername, &v.MQTTPassword, &v.MQTTTopic, &v.ForwardUplinks, &v.Provider, &v.MQTTAuth)
		return v, err
	})
}

// NATSServers: ThingPark connections that publish over NATS's MQTT listener (a zl1_ token issued,
// D53) -- their messages arrive on the LNS stream, not on a broker of their own.
func (s Store) NATSServers(ctx context.Context) ([]Server, error) {
	rows, err := s.Pool.Query(ctx, `select id::text, organization_id::text, name, '', '', '', mqtt_topic, forward_uplinks, provider
		from lns.servers where provider = 'thingpark' and mqtt_token_sha256 is not null order by id`)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (Server, error) {
		var v Server
		err := r.Scan(&v.ID, &v.OrgID, &v.Name, &v.MQTTURL, &v.MQTTUsername, &v.MQTTPassword, &v.MQTTTopic, &v.ForwardUplinks, &v.Provider)
		return v, err
	})
}

// Device: the mirrored ChirpStack device and, when linked, its registry model (decoder key).
type Device struct {
	ID       string
	Model    string // "" = not registered in zc8
	DeviceID string // registry device id ("" when unlinked)
}

func (s Store) Device(ctx context.Context, serverID, devEUI string) (Device, bool, error) {
	var d Device
	err := s.Pool.QueryRow(ctx, `select l.id::text, coalesce(r.device_model,''), coalesce(r.id::text,'')
		from lns.devices l
		left join public.devices r on r.id = l.registry_device_id
		where l.server_id = $1 and l.dev_eui = $2`, serverID, devEUI).Scan(&d.ID, &d.Model, &d.DeviceID)
	if err == pgx.ErrNoRows {
		return d, false, nil
	}
	return d, err == nil, err
}

const keepUplinks = 50

func (s Store) RecordUplink(ctx context.Context, srv Server, d Device, ev *Event, sensorTypes []string) error {
	if sensorTypes == nil {
		sensorTypes = []string{}
	}
	types, _ := json.Marshal(sensorTypes)
	gws := ev.Gateways()
	rx, _ := json.Marshal(gws)
	rssi, snr := ev.Signal()
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if _, err := tx.Exec(ctx, `insert into lns.uplinks (organization_id, server_id, lns_device_id, dev_eui, received_at, f_cnt, f_port, dr, sensor_types, payload_b64, rx)
		values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
		srv.OrgID, srv.ID, d.ID, ev.DeviceInfo.DevEUI, ev.Time, ev.FCnt, ev.FPort, ev.DR, types, base64.StdEncoding.EncodeToString(ev.Data), rx); err != nil {
		return err
	}
	// The gateways that relayed it are alive (between the API's 2-minute state syncs).
	if len(gws) > 0 {
		ids := make([]string, len(gws))
		for i, g := range gws {
			ids[i] = g.GatewayID
		}
		if _, err := tx.Exec(ctx, `update lns.gateways set last_uplink_at = greatest(coalesce(last_uplink_at, $3), $3)
			where server_id = $1 and gateway_id = any($2)`, srv.ID, ids, ev.Time); err != nil {
			return err
		}
	}
	if _, err := tx.Exec(ctx, `delete from lns.uplinks where lns_device_id = $1 and id not in
		(select id from lns.uplinks where lns_device_id = $1 order by received_at desc limit $2)`, d.ID, keepUplinks); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `update lns.devices set last_seen_at = greatest(coalesce(last_seen_at, $2), $2), last_dr = coalesce($3, last_dr),
		last_f_cnt = coalesce($4, last_f_cnt), last_rssi = coalesce($5, last_rssi), last_snr = coalesce($6, last_snr) where id = $1`,
		d.ID, ev.Time, ev.DR, ev.FCnt, rssi, snr); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// txack: the gateway transmitted it. ack: the device confirmed it (or explicitly didn't).
func (s Store) DownlinkSent(ctx context.Context, srv Server, queueItemID string, at time.Time) (int64, error) {
	tag, err := s.Pool.Exec(ctx, `update lns.downlinks set status = 'sent', sent_at = $3, updated_at = now()
		where server_id = $1 and queue_item_id = $2 and status = 'queued'`, srv.ID, queueItemID, at)
	return tag.RowsAffected(), err
}

func (s Store) DownlinkAck(ctx context.Context, srv Server, queueItemID string, acknowledged bool, at time.Time) (int64, error) {
	status, errText := "delivered", any(nil)
	if !acknowledged {
		status, errText = "failed", "the device didn't acknowledge the downlink"
	}
	tag, err := s.Pool.Exec(ctx, `update lns.downlinks set status = $3, error = $4, acked_at = $5, sent_at = coalesce(sent_at, $5), updated_at = now()
		where server_id = $1 and queue_item_id = $2 and status in ('queued','sent')`, srv.ID, queueItemID, status, errText, at)
	return tag.RowsAffected(), err
}

func (s Store) DeviceStatus(ctx context.Context, srv Server, devEUI string, margin *int, battery *float64) error {
	_, err := s.Pool.Exec(ctx, `update lns.devices set margin = coalesce($3, margin), battery_level = coalesce($4, battery_level) where server_id = $1 and dev_eui = $2`,
		srv.ID, devEUI, margin, battery)
	return err
}

func (s Store) SeenEvents(ctx context.Context, srv Server) error {
	_, err := s.Pool.Exec(ctx, `update lns.servers set events_seen_at = now() where id = $1 and (events_seen_at is null or events_seen_at < now() - interval '30 seconds')`, srv.ID)
	return err
}
