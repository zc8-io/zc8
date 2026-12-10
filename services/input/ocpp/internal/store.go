package internal

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Store: the ev schema (apps/api drizzle/ev) as the CSMS reads and writes it. apps/api's database,
// owner role (the CSMS serves every org's chargers; each query is keyed by the charger's own row).
type Store struct{ Pool *pgxpool.Pool }

type Charger struct {
	ID, OrgID, DeviceID, Name, ChargePointID string
	PasswordSHA256                           string
}

var ErrUnknown = errors.New("unknown charge point")

func (s Store) ChargerByCPID(ctx context.Context, cpid string) (Charger, error) {
	var c Charger
	err := s.Pool.QueryRow(ctx, `select c.id::text, c.organization_id::text, c.registry_device_id::text, c.name, c.charge_point_id, coalesce(c.password_sha256, '')
		from ev.chargers c join public.devices d on d.id = c.registry_device_id
		where c.charge_point_id = $1 and d.allow`, cpid).Scan(&c.ID, &c.OrgID, &c.DeviceID, &c.Name, &c.ChargePointID, &c.PasswordSHA256)
	if errors.Is(err, pgx.ErrNoRows) {
		return c, ErrUnknown
	}
	return c, err
}

func (s Store) Connected(ctx context.Context, chargerID string, up bool, protocol string) error {
	if up {
		_, err := s.Pool.Exec(ctx, `update ev.chargers set connected_at = now(), last_seen_at = now(), protocol = nullif($2, '') where id = $1`, chargerID, protocol)
		return err
	}
	_, err := s.Pool.Exec(ctx, `update ev.chargers set connected_at = null where id = $1`, chargerID)
	return err
}

func (s Store) Seen(ctx context.Context, chargerID string) error {
	_, err := s.Pool.Exec(ctx, `update ev.chargers set last_seen_at = now() where id = $1`, chargerID)
	return err
}

func (s Store) Boot(ctx context.Context, chargerID, vendor, model, serial, firmware string) error {
	_, err := s.Pool.Exec(ctx, `update ev.chargers set vendor = nullif($2, ''), model = nullif($3, ''), serial_number = nullif($4, ''), firmware = nullif($5, ''), last_boot_at = now(), last_seen_at = now() where id = $1`,
		chargerID, vendor, model, serial, firmware)
	return err
}

func (s Store) Status(ctx context.Context, c Charger, connector int, status, errorCode, info string) error {
	_, err := s.Pool.Exec(ctx, `insert into ev.connectors (organization_id, charger_id, connector_id, status, error_code, info, updated_at)
		values ($1, $2, $3, $4, nullif($5, ''), nullif($6, ''), now())
		on conflict (charger_id, connector_id) do update set status = excluded.status, error_code = excluded.error_code, info = excluded.info, updated_at = now()`,
		c.OrgID, c.ID, connector, status, errorCode, info)
	return err
}

// TagAccepted: an enabled tag of the charger's org (a member's app tag or an RFID card), and its user.
func (s Store) TagAccepted(ctx context.Context, orgID, idTag string) (bool, *string, error) {
	var user *string
	err := s.Pool.QueryRow(ctx, `select user_id::text from ev.id_tags where organization_id = $1 and id_tag = $2 and enabled`, orgID, idTag).Scan(&user)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil, nil
	}
	return err == nil, user, err
}

// StartSession opens a session and returns its transaction id. The price per kWh in force is copied
// onto it: the charger's own, else a device group's its device belongs to (the lowest), else the org's.
func (s Store) StartSession(ctx context.Context, c Charger, connector int, idTag string, user *string, authorized bool, meterStartWh float64, at time.Time, ocppTx string) (int, error) {
	var tx int
	err := s.Pool.QueryRow(ctx, `
		with price as (
		  select price_per_kwh, currency from (
		    select 1 as p, t.price_per_kwh, t.currency from ev.tariffs t where t.organization_id = $1 and t.scope = 'charger' and t.target_id = $2::uuid
		    union all select 2, t.price_per_kwh, t.currency from ev.tariffs t
		      join public.device_group_devices g on g.device_group_id = t.target_id and g.device_id = $3::uuid
		      where t.organization_id = $1 and t.scope = 'group'
		    union all select 3, t.price_per_kwh, t.currency from ev.tariffs t where t.organization_id = $1 and t.scope = 'org'
		  ) x order by p, price_per_kwh limit 1)
		insert into ev.sessions (organization_id, charger_id, connector_id, transaction_id, id_tag, user_id, authorized, started_at, meter_start_wh, last_meter_wh, last_meter_at, price_per_kwh, currency, ocpp_tx)
		select $1, $2::uuid, $4, nextval('ev.transaction_seq'), $5, $6::uuid, $7, $8, $9, $9, $8, (select price_per_kwh from price), coalesce((select currency from price), 'BRL'), nullif($10, '')
		returning transaction_id`,
		c.OrgID, c.ID, c.DeviceID, connector, idTag, user, authorized, at, meterStartWh, ocppTx).Scan(&tx)
	return tx, err
}

// Meter: a transaction's progress from its MeterValues (energy register in Wh, power in W; either may be absent).
func (s Store) Meter(ctx context.Context, chargerID string, tx int, energyWh, powerW *float64, at time.Time) error {
	_, err := s.Pool.Exec(ctx, `update ev.sessions set
		  last_meter_wh = coalesce($3, last_meter_wh), last_power_w = coalesce($4, last_power_w), last_meter_at = $5,
		  energy_wh = greatest(0, coalesce($3, last_meter_wh, meter_start_wh) - meter_start_wh)
		where charger_id = $1 and transaction_id = $2 and status = 'active'`, chargerID, tx, energyWh, powerW, at)
	return err
}

// StopSession closes a transaction: energy from the meter readings, cost = kWh x the session's price.
func (s Store) StopSession(ctx context.Context, chargerID string, tx int, meterStopWh float64, at time.Time, reason string) error {
	_, err := s.Pool.Exec(ctx, `update ev.sessions set status = 'completed', stopped_at = $4, meter_stop_wh = $3, last_meter_wh = $3, last_power_w = 0,
		  energy_wh = greatest(0, $3 - meter_start_wh), stop_reason = nullif($5, ''),
		  cost = case when price_per_kwh is null then null else round((greatest(0, $3 - meter_start_wh) / 1000.0)::numeric * price_per_kwh, 4) end
		where charger_id = $1 and transaction_id = $2 and status = 'active'`, chargerID, tx, meterStopWh, at, reason)
	return err
}

// OCPP 2.0.1: our transaction id for the charger's own (string) one; 0 when unknown.
func (s Store) TxByOcpp(ctx context.Context, chargerID, ocppTx string) (int, error) {
	var tx int
	err := s.Pool.QueryRow(ctx, `select transaction_id from ev.sessions where charger_id = $1 and ocpp_tx = $2`, chargerID, ocppTx).Scan(&tx)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, nil
	}
	return tx, err
}

// ...and the charger's id for ours (commands to a 2.0.1 charger name its transaction).
func (s Store) OcppByTx(ctx context.Context, chargerID string, tx int) (string, error) {
	var id *string
	err := s.Pool.QueryRow(ctx, `select ocpp_tx from ev.sessions where charger_id = $1 and transaction_id = $2`, chargerID, tx).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) || id == nil {
		return "", nil
	}
	return *id, err
}

// SetTag: 2.0.1 sends the idToken when the driver authorizes, which may come after the transaction
// started (plug in first, badge later): the session gets its tag, user and authorization then.
func (s Store) SetTag(ctx context.Context, chargerID string, tx int, idTag string, user *string, ok bool) error {
	_, err := s.Pool.Exec(ctx, `update ev.sessions set id_tag = $3, user_id = $4::uuid, authorized = $5 where charger_id = $1 and transaction_id = $2`, chargerID, tx, idTag, user, ok)
	return err
}

// LastMeter: a session's latest energy register (Wh), for a 2.0.1 transaction that ends without one.
func (s Store) LastMeter(ctx context.Context, chargerID string, tx int) (float64, error) {
	var wh float64
	err := s.Pool.QueryRow(ctx, `select coalesce(last_meter_wh, meter_start_wh) from ev.sessions where charger_id = $1 and transaction_id = $2`, chargerID, tx).Scan(&wh)
	return wh, err
}
