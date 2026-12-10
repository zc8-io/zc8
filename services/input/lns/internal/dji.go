package internal

// DJI bridge (DECISIONS.md D54): DJI Pilot 2 on an aircraft's remote controller talks the DJI Cloud
// API over NATS's MQTT listener (login: the aircraft's zdj1_ token; services/nats-auth scopes it to
// that controller's and aircraft's topics). MQTT topic thing/product/{sn}/osd = NATS subject
// thing.product.{sn}.osd. This bridge is the "cloud server" side:
//
//	sys.product.{rc}.status       online / topology (update_topo)  -> reply status_reply {result:0}
//	thing.product.{aircraft}.osd  telemetry, ~0.5-1 Hz             -> ingest.{org}.{device} (parser decodes it
//	                                                                   with packages/go-parse/devices/dji) + live
//	                                                                   position + flight detection/track
//	thing.product.{rc}.events     events (need_reply)              -> events_reply {result:0}
//	thing.product.{rc}.requests   requests                         -> requests_reply {result:0}
//
// Flights: airborne = DJI mode_code not in {0 standby, 1-2 takeoff preparation, 13 upgrading,
// 14 not connected}; a flight starts at the first airborne OSD and ends after LandedFor on the
// ground, or LostAfter without telemetry. Its track (one point per >= 2 s or >= 5 m) is flushed to
// drones.flights every FlushEvery. One bridge instance per stack (the flight state is in memory).

import (
	"context"
	"encoding/json"
	"log"
	"math"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/nats-io/nats.go"
	"github.com/nats-io/nats.go/jetstream"

	proto "github.com/zc8-io/zc8/packages/go-proto"
)

const (
	LandedFor  = 20 * time.Second
	LostAfter  = 90 * time.Second
	FlushEvery = 15 * time.Second
)

type djiAircraft struct {
	ID, OrgID, Name, RCSN, AircraftSN, DeviceID string
}

type djiFlight struct {
	ID           string
	aircraft     djiAircraft
	track        [][5]any
	lastT        time.Time
	lastLat      float64
	lastLng      float64
	distance     float64
	maxElevation float64
	batteryStart *float64
	batteryEnd   *float64
	landedSince  time.Time
	lastSeen     time.Time
	dirty        bool
}

type DJIBridge struct {
	NC   *nats.Conn
	JS   jetstream.JetStream
	Pool *pgxpool.Pool

	mu       sync.Mutex
	bySN     map[string]djiAircraft
	flights  map[string]*djiFlight // aircraft id -> open flight
	posWrite map[string]time.Time
	loadedAt time.Time
}

type djiMsg struct {
	Tid       string          `json:"tid"`
	Bid       string          `json:"bid"`
	Timestamp int64           `json:"timestamp"`
	Method    string          `json:"method"`
	NeedReply int             `json:"need_reply"`
	Gateway   string          `json:"gateway"`
	Data      json.RawMessage `json:"data"`
}

type djiOSD struct {
	Latitude        *float64 `json:"latitude"`
	Longitude       *float64 `json:"longitude"`
	Height          *float64 `json:"height"`
	Elevation       *float64 `json:"elevation"`
	AttitudeHead    *float64 `json:"attitude_head"`
	HorizontalSpeed *float64 `json:"horizontal_speed"`
	ModeCode        *int     `json:"mode_code"`
	HomeLatitude    *float64 `json:"home_latitude"`
	HomeLongitude   *float64 `json:"home_longitude"`
	Battery         *struct {
		CapacityPercent *float64 `json:"capacity_percent"`
	} `json:"battery"`
}

// Airborne: the DJI mode codes where the aircraft is (or may be) in the air.
func Airborne(mode int) bool {
	switch mode {
	case 0, 1, 2, 13, 14:
		return false
	}
	return true
}

// Haversine distance in meters.
func Haversine(lat1, lng1, lat2, lng2 float64) float64 {
	const r = 6371000.0
	p1, p2 := lat1*math.Pi/180, lat2*math.Pi/180
	dp, dl := (lat2-lat1)*math.Pi/180, (lng2-lng1)*math.Pi/180
	a := math.Sin(dp/2)*math.Sin(dp/2) + math.Cos(p1)*math.Cos(p2)*math.Sin(dl/2)*math.Sin(dl/2)
	return 2 * r * math.Asin(math.Sqrt(a))
}

func (b *DJIBridge) refresh(ctx context.Context) {
	qctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	rows, err := b.Pool.Query(qctx, `select id::text, organization_id::text, name, rc_sn, aircraft_sn, coalesce(registry_device_id::text, '')
		from drones.aircraft where rc_sn is not null and aircraft_sn is not null`)
	if err != nil {
		log.Printf("[dji] load aircraft: %v", err)
		return
	}
	defer rows.Close()
	m := map[string]djiAircraft{}
	for rows.Next() {
		var a djiAircraft
		if err := rows.Scan(&a.ID, &a.OrgID, &a.Name, &a.RCSN, &a.AircraftSN, &a.DeviceID); err != nil {
			log.Printf("[dji] scan: %v", err)
			return
		}
		m[strings.ToUpper(a.RCSN)] = a
		m[strings.ToUpper(a.AircraftSN)] = a
	}
	b.mu.Lock()
	b.bySN = m
	b.loadedAt = time.Now()
	b.mu.Unlock()
}

// lookup finds the aircraft of a controller/aircraft serial number. An unknown one reloads the list
// at once (at most every 5 s): a controller paired a moment ago must not lose its first messages --
// Pilot 2 sends some (live_capacity) only when they change.
func (b *DJIBridge) lookup(sn string) (djiAircraft, bool) {
	b.mu.Lock()
	a, ok := b.bySN[strings.ToUpper(sn)]
	stale := !ok && time.Since(b.loadedAt) > 5*time.Second
	b.mu.Unlock()
	if !stale {
		return a, ok
	}
	b.refresh(context.Background())
	b.mu.Lock()
	defer b.mu.Unlock()
	a, ok = b.bySN[strings.ToUpper(sn)]
	return a, ok
}

// Run subscribes and blocks until ctx ends.
func (b *DJIBridge) Run(ctx context.Context) error {
	b.flights, b.posWrite = map[string]*djiFlight{}, map[string]time.Time{}
	b.refresh(ctx)
	subs := []struct {
		subject string
		fn      func(*nats.Msg, string)
	}{
		{"sys.product.*.status", b.onStatus},
		{"thing.product.*.osd", b.onOSD},
		{"thing.product.*.events", b.onEvents},
		{"thing.product.*.requests", b.onRequests},
		{"thing.product.*.state", b.onState},
		{"thing.product.*.services_reply", b.onServicesReply},
		{"dji.cmd.*", b.onCommand},
	}
	for _, s := range subs {
		fn := s.fn
		if _, err := b.NC.QueueSubscribe(s.subject, "dji", func(m *nats.Msg) {
			parts := strings.Split(m.Subject, ".")
			if len(parts) >= 3 {
				fn(m, parts[2])
			}
		}); err != nil {
			return err
		}
	}
	log.Printf("[dji] bridge on NATS (DJI Cloud API over MQTT: sys.product.*.status, thing.product.*.osd/state/events/requests/services_reply; live commands on dji.cmd.*)")
	tick := time.NewTicker(5 * time.Second)
	refresh := time.NewTicker(30 * time.Second)
	defer tick.Stop()
	defer refresh.Stop()
	for {
		select {
		case <-ctx.Done():
			b.flushAll(false)
			return nil
		case <-refresh.C:
			b.refresh(ctx)
		case <-tick.C:
			b.housekeep()
			b.expireCommands()
		}
	}
}

func (b *DJIBridge) reply(subject string, in djiMsg, data any) {
	out, _ := json.Marshal(map[string]any{"tid": in.Tid, "bid": in.Bid, "timestamp": time.Now().UnixMilli(), "method": in.Method, "data": data})
	if err := b.NC.Publish(subject, out); err != nil {
		log.Printf("[dji] reply %s: %v", subject, err)
	}
}

func (b *DJIBridge) onStatus(m *nats.Msg, sn string) {
	var in djiMsg
	if json.Unmarshal(m.Data, &in) != nil {
		return
	}
	a, ok := b.lookup(sn)
	if !ok {
		log.Printf("[dji] status from unknown controller %s (not registered in any org)", sn)
		return
	}
	b.reply("sys.product."+sn+".status_reply", in, map[string]any{"result": 0})
	if in.Method == "update_topo" {
		var topo struct {
			SubDevices []struct {
				SN string `json:"sn"`
			} `json:"sub_devices"`
		}
		_ = json.Unmarshal(in.Data, &topo)
		online := len(topo.SubDevices) > 0
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if online {
			_, _ = b.Pool.Exec(ctx, `update drones.aircraft set online_at = now() where id = $1`, a.ID)
		} else {
			// the aircraft left the controller: no position updates, and no live video any more
			_, _ = b.Pool.Exec(ctx, `update drones.aircraft set online_at = null, live_status = null where id = $1`, a.ID)
		}
	}
}

func (b *DJIBridge) onEvents(m *nats.Msg, sn string) {
	var in djiMsg
	if json.Unmarshal(m.Data, &in) != nil {
		return
	}
	if in.NeedReply == 1 {
		b.reply("thing.product."+sn+".events_reply", in, map[string]any{"result": 0})
	}
}

func (b *DJIBridge) onRequests(m *nats.Msg, sn string) {
	var in djiMsg
	if json.Unmarshal(m.Data, &in) != nil {
		return
	}
	b.reply("thing.product."+sn+".requests_reply", in, map[string]any{"result": 0, "output": map[string]any{}})
}

func (b *DJIBridge) onOSD(m *nats.Msg, sn string) {
	a, ok := b.lookup(sn)
	if !ok {
		return // an unknown device
	}
	var in djiMsg
	if json.Unmarshal(m.Data, &in) != nil {
		return
	}
	if !strings.EqualFold(sn, a.AircraftSN) {
		b.onRCState(sn, in.Data) // the controller's own OSD: its battery, ..., and live_status
		return
	}
	var osd djiOSD
	_ = json.Unmarshal(in.Data, &osd)
	ts := time.Now().UTC()
	if in.Timestamp > 0 {
		ts = time.UnixMilli(in.Timestamp).UTC()
	}
	// 1. Telemetry into the pipeline, decoded once by the parser like any device's.
	if a.DeviceID != "" {
		org, device := token(a.OrgID), token(a.DeviceID)
		env := proto.IngestEnvelope{EventID: EventID(device, 0, ts, m.Data), Org: org, Device: device, Provider: "dji", Port: 0, Raw: m.Data, Timestamp: ts}
		body, _ := json.Marshal(env)
		if _, err := b.JS.PublishAsync("ingest."+org+"."+device, body, jetstream.WithMsgID(env.EventID)); err != nil {
			log.Printf("[dji] ingest %s: %v", a.Name, err)
		}
	}
	// 2. Live position (at most once a second) and 3. flight.
	b.track(a, osd, ts)
}

func (b *DJIBridge) track(a djiAircraft, osd djiOSD, ts time.Time) {
	hasPos := osd.Latitude != nil && osd.Longitude != nil && !(*osd.Latitude == 0 && *osd.Longitude == 0)
	b.mu.Lock()
	last := b.posWrite[a.ID]
	writePos := hasPos && ts.Sub(last) >= time.Second
	if writePos {
		b.posWrite[a.ID] = ts
	}
	b.mu.Unlock()
	if writePos {
		pos := map[string]any{"lat": *osd.Latitude, "lng": *osd.Longitude, "at": ts.Format(time.RFC3339Nano)}
		if osd.Height != nil {
			pos["height"] = *osd.Height
		}
		if osd.Elevation != nil {
			pos["elevation"] = *osd.Elevation
		}
		if osd.AttitudeHead != nil {
			pos["heading"] = *osd.AttitudeHead
		}
		if osd.HorizontalSpeed != nil {
			pos["speed"] = *osd.HorizontalSpeed
		}
		if osd.ModeCode != nil {
			pos["mode"] = *osd.ModeCode
		}
		if osd.Battery != nil && osd.Battery.CapacityPercent != nil {
			pos["battery"] = *osd.Battery.CapacityPercent
		}
		raw, _ := json.Marshal(pos)
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		_, _ = b.Pool.Exec(ctx, `update drones.aircraft set last_position = $2::jsonb, last_seen_at = $3 where id = $1`, a.ID, string(raw), ts)
		cancel()
	}
	if osd.ModeCode == nil {
		return
	}
	airborne := Airborne(*osd.ModeCode)
	b.mu.Lock()
	f := b.flights[a.ID]
	b.mu.Unlock()
	if f == nil && airborne {
		f = b.startFlight(a, osd, ts)
		if f == nil {
			return
		}
	}
	if f == nil {
		return
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	f.lastSeen = time.Now()
	if osd.Battery != nil && osd.Battery.CapacityPercent != nil {
		v := *osd.Battery.CapacityPercent
		if f.batteryStart == nil {
			f.batteryStart = &v
		}
		f.batteryEnd = &v
	}
	if osd.Elevation != nil && *osd.Elevation > f.maxElevation {
		f.maxElevation = *osd.Elevation
	}
	if hasPos {
		lat, lng := *osd.Latitude, *osd.Longitude
		moved := 0.0
		if f.lastT.IsZero() {
			moved = 1e9
		} else {
			moved = Haversine(f.lastLat, f.lastLng, lat, lng)
		}
		if f.lastT.IsZero() || ts.Sub(f.lastT) >= 2*time.Second || moved >= 5 {
			if !f.lastT.IsZero() {
				f.distance += moved
			}
			var elev, head any
			if osd.Elevation != nil {
				elev = math.Round(*osd.Elevation*10) / 10
			}
			if osd.AttitudeHead != nil {
				head = math.Round(*osd.AttitudeHead)
			}
			f.track = append(f.track, [5]any{ts.UnixMilli(), lat, lng, elev, head})
			f.lastT, f.lastLat, f.lastLng, f.dirty = ts, lat, lng, true
		}
	}
	if airborne {
		f.landedSince = time.Time{}
	} else if f.landedSince.IsZero() {
		f.landedSince = time.Now()
	}
}

// startFlight opens a flight, or resumes the one left open (bridge restart mid-flight).
func (b *DJIBridge) startFlight(a djiAircraft, osd djiOSD, ts time.Time) *djiFlight {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	f := &djiFlight{aircraft: a, lastSeen: time.Now()}
	var trackRaw []byte
	var dist, maxEl *float64
	err := b.Pool.QueryRow(ctx, `select id::text, track::text, distance_m, max_elevation_m from drones.flights
		where aircraft_id = $1 and status = 'flying' and started_at > now() - interval '6 hours' order by started_at desc limit 1`, a.ID).Scan(&f.ID, &trackRaw, &dist, &maxEl)
	if err == nil {
		_ = json.Unmarshal(trackRaw, &f.track)
		if dist != nil {
			f.distance = *dist
		}
		if maxEl != nil {
			f.maxElevation = *maxEl
		}
		if n := len(f.track); n > 0 {
			if t, ok := f.track[n-1][0].(float64); ok {
				f.lastT = time.UnixMilli(int64(t))
			}
			f.lastLat, _ = f.track[n-1][1].(float64)
			f.lastLng, _ = f.track[n-1][2].(float64)
		}
		log.Printf("[dji] %s: resuming flight %s", a.Name, f.ID)
	} else {
		var homeLat, homeLng any
		if osd.HomeLatitude != nil && osd.HomeLongitude != nil && !(*osd.HomeLatitude == 0 && *osd.HomeLongitude == 0) {
			homeLat, homeLng = *osd.HomeLatitude, *osd.HomeLongitude
		}
		// A flight planned for this aircraft (authorization recorded beforehand) becomes this one.
		err = b.Pool.QueryRow(ctx, `update drones.flights set status = 'flying', started_at = $2, home_lat = $3, home_lng = $4
			where id = (select id from drones.flights where aircraft_id = $1 and status = 'planned' and created_at > now() - interval '24 hours' order by created_at desc limit 1)
			returning id::text`, a.ID, ts, homeLat, homeLng).Scan(&f.ID)
		if err != nil {
			err = b.Pool.QueryRow(ctx, `insert into drones.flights (organization_id, aircraft_id, status, started_at, home_lat, home_lng)
				values ($1, $2, 'flying', $3, $4, $5) returning id::text`, a.OrgID, a.ID, ts, homeLat, homeLng).Scan(&f.ID)
		}
		if err != nil {
			log.Printf("[dji] %s: start flight: %v", a.Name, err)
			return nil
		}
		log.Printf("[dji] %s: takeoff, flight %s", a.Name, f.ID)
	}
	b.mu.Lock()
	b.flights[a.ID] = f
	b.mu.Unlock()
	return f
}

func (b *DJIBridge) housekeep() {
	b.mu.Lock()
	var ending, flushing []*djiFlight
	for id, f := range b.flights {
		landed := !f.landedSince.IsZero() && time.Since(f.landedSince) >= LandedFor
		lost := time.Since(f.lastSeen) >= LostAfter
		if landed || lost {
			ending = append(ending, f)
			delete(b.flights, id)
		} else if f.dirty {
			flushing = append(flushing, f)
		}
	}
	b.mu.Unlock()
	for _, f := range flushing {
		b.flush(f, false)
	}
	for _, f := range ending {
		b.flush(f, true)
		log.Printf("[dji] %s: flight %s ended (%.0f m, %d points)", f.aircraft.Name, f.ID, f.distance, len(f.track))
	}
}

func (b *DJIBridge) flushAll(end bool) {
	b.mu.Lock()
	list := make([]*djiFlight, 0, len(b.flights))
	for _, f := range b.flights {
		list = append(list, f)
	}
	b.mu.Unlock()
	// A restart resumes the flight (startFlight finds it open); only an explicit end closes it.
	for _, f := range list {
		b.flush(f, end)
	}
}

func (b *DJIBridge) flush(f *djiFlight, end bool) {
	b.mu.Lock()
	track, _ := json.Marshal(f.track)
	dist, maxEl, bs, be, lastT := f.distance, f.maxElevation, f.batteryStart, f.batteryEnd, f.lastT
	f.dirty = false
	b.mu.Unlock()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	q := `update drones.flights set track = $2::jsonb, distance_m = $3, max_elevation_m = $4, battery_start = $5, battery_end = $6 where id = $1`
	args := []any{f.ID, string(track), math.Round(dist), maxEl, bs, be}
	if end {
		endedAt := lastT
		if endedAt.IsZero() {
			endedAt = time.Now()
		}
		q = `update drones.flights set track = $2::jsonb, distance_m = $3, max_elevation_m = $4, battery_start = $5, battery_end = $6, status = 'done', ended_at = $7 where id = $1`
		args = append(args, endedAt)
	}
	if _, err := b.Pool.Exec(ctx, q, args...); err != nil {
		log.Printf("[dji] flush flight %s: %v", f.ID, err)
	}
}
