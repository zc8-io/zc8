// One output.influxdb3 service (apps/api transport.services + service_output_influxdb3_config),
// run by packages/go-integration's Manager (apps/docs/src/content/docs/engineering/decisions.md D2): its own InfluxDB
// client (host/port/database, token decrypted with SECRETS_KEY), and -- D1 -- its own NATS
// connection authenticated as the service itself (zs1_ token -> services/nats-auth JWT whose
// permissions cover only this service's consumers), one durable consumer per source org
// (out-{service}-{org}, single filter: own org data.{org}.>, other org
// data.{org}.*.p.>) so the NATS server refuses anything else, and `workers` goroutines
// per consumer, each fetching a batch, keeping only routed records, writing them in one call, then
// acking -- or nak'ing the whole batch for redelivery when the write fails.
//
// Points keep the CLAUDE.md sensor_data tag schema (sensor_type, device_model, device_id,
// provider, dev_eui, sensor_id, asset_id) and add `org` and `team` (32-hex ids) so a shared
// database stays filterable per tenant.
package internal

import (
	"context"
	"encoding/json"
	"fmt"
	"github.com/zc8-io/zc8/packages/go-infra/nats/obs"
	"log"
	"sync"
	"sync/atomic"
	"time"

	"github.com/InfluxCommunity/influxdb3-go/v2/influxdb3"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/nats-io/nats.go"
	"github.com/nats-io/nats.go/jetstream"

	infranats "github.com/zc8-io/zc8/packages/go-infra/nats"

	"github.com/zc8-io/zc8/packages/go-infra/secrets"
	integration "github.com/zc8-io/zc8/packages/go-integration"
	proto "github.com/zc8-io/zc8/packages/go-proto"
)

// Deps is what every adapter shares: where NATS is (sentinel creds -- the service's identity
// comes from its own token), the database (for its token) and the secrets box.
type Deps struct {
	NATS infranats.Config // Creds = sentinel creds file
	Pool *pgxpool.Pool
	Box  *secrets.Box
}

type Adapter struct {
	entry       integration.Entry
	deps        Deps
	nc          *nats.Conn
	box         *secrets.Box
	routes      atomic.Pointer[integration.Routes]
	client      *influxdb3.Client
	measurement string
	batchSize   int
	flushWait   time.Duration
	workers     int

	cancel context.CancelFunc
	wg     sync.WaitGroup

	written atomic.Int64
	dropped atomic.Int64 // records outside this service's routes
}

func NewFactory(deps Deps) integration.Factory {
	return func(e integration.Entry, routes *integration.Routes) (integration.Adapter, error) {
		a := &Adapter{
			entry:       e,
			deps:        deps,
			box:         deps.Box,
			measurement: integration.String(e.Config, "measurement", "sensor_data"),
			batchSize:   max(1, integration.Int(e.Config, "batch_size", 5000)),
			flushWait:   time.Duration(max(100, integration.Int(e.Config, "flush_interval_ms", 2000))) * time.Millisecond,
			workers:     max(1, integration.Int(e.Config, "workers", 4)),
		}
		a.routes.Store(routes)
		return a, nil
	}
}

func (a *Adapter) SetRoutes(r *integration.Routes) { a.routes.Store(r) }

func (a *Adapter) Start(ctx context.Context) error {
	routes := a.routes.Load()
	if len(routes.Grants) == 0 {
		// No profile routes any data here yet: nothing to consume. The manager restarts this
		// adapter as soon as a source appears (the filters are part of its fingerprint).
		log.Printf("influxdb3[%s]: no sources routed to this service, idle", a.entry.Name)
		return nil
	}
	token, err := a.box.Open(integration.String(a.entry.Config, "token", ""))
	if err != nil {
		return fmt.Errorf("token: %w", err)
	}
	scheme := "http"
	if integration.Bool(a.entry.Config, "use_tls", false) {
		scheme = "https"
	}
	host := fmt.Sprintf("%s://%s:%d", scheme, integration.String(a.entry.Config, "host", "localhost"), integration.Int(a.entry.Config, "port", 8181))
	a.client, err = influxdb3.New(influxdb3.ClientConfig{Host: host, Token: token, Database: integration.String(a.entry.Config, "database", "")})
	if err != nil {
		return fmt.Errorf("influxdb3 client: %w", err)
	}

	// The service's own NATS identity (D1): sentinel creds + its zs1_ token; nats-auth answers
	// with a JWT allowing only out-{service}-{org} consumers on its granted subjects. Private inbox
	// prefix, because that's the only reply subject the JWT lets it subscribe to.
	svcToken, err := integration.ServiceToken(ctx, a.deps.Pool, a.box, a.entry.ID)
	if err != nil {
		a.client.Close()
		return err
	}
	a.nc, err = infranats.Connect(a.deps.NATS, "svc", a.entry.Token(),
		nats.Token(svcToken), nats.CustomInboxPrefix("_INBOX_"+a.entry.Token()))
	if err != nil {
		a.client.Close()
		return fmt.Errorf("nats connect as service: %w", err)
	}
	js, err := jetstream.New(a.nc)
	if err != nil {
		a.close()
		return err
	}

	// Boundary canary (D1): this identity must NOT be able to consume everything. If the server
	// lets it, permissions are misconfigured -- undo and refuse to run rather than operate
	// over-privileged. Runs on every start, so a regression shows up in the logs immediately.
	if err := canary(ctx, js, a.entry.Token()); err != nil {
		a.close()
		return err
	}

	runCtx, cancel := context.WithCancel(ctx)
	a.cancel = cancel
	perConsumer := max(1, (a.workers+len(routes.Grants)-1)/len(routes.Grants))
	for _, g := range routes.Grants {
		// Single FilterSubject (not FilterSubjects) so the filter is part of the CREATE subject the
		// server checks against the JWT. DeliverAll on first creation: writes are idempotent (same
		// series + timestamp overwrite), so catching up on DATA's retained window is lossless.
		cons, err := js.CreateOrUpdateConsumer(ctx, "DATA", jetstream.ConsumerConfig{
			Durable:       g.Consumer(a.entry.Token()),
			FilterSubject: g.Filter,
			AckPolicy:     jetstream.AckExplicitPolicy,
			AckWait:       60 * time.Second,
			MaxAckPending: a.batchSize * perConsumer,
			DeliverPolicy: jetstream.DeliverAllPolicy,
		})
		if err != nil {
			cancel()
			a.wg.Wait()
			a.close()
			return fmt.Errorf("consumer for %s: %w", g.Filter, err)
		}
		for i := range perConsumer {
			a.wg.Add(1)
			go a.work(runCtx, cons, i)
		}
	}
	log.Printf("influxdb3[%s]: %s/%s as svc:%s, %d consumer(s) %v, %d workers each, batch %d", a.entry.Name, host, integration.String(a.entry.Config, "database", ""), a.entry.Token(), len(routes.Grants), routes.Filters, perConsumer, a.batchSize)
	return nil
}

func canary(ctx context.Context, js jetstream.JetStream, svc string) error {
	cctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	name := "out-" + svc + "-canary"
	_, err := js.CreateOrUpdateConsumer(cctx, "DATA", jetstream.ConsumerConfig{Durable: name, FilterSubject: "data.>", AckPolicy: jetstream.AckExplicitPolicy})
	if err == nil {
		_ = js.DeleteConsumer(context.Background(), "DATA", name)
		return fmt.Errorf("SECURITY: service identity could create a consumer on all of DATA -- refusing to run (check SK_SERVICE / nats-auth ServicePermissions)")
	}
	log.Printf("influxdb3[svc:%s]: boundary verified -- consumer on data.> refused (%v)", svc, err)
	return nil
}

func (a *Adapter) close() {
	if a.nc != nil {
		_ = a.nc.Drain()
	}
	if a.client != nil {
		_ = a.client.Close()
	}
}

func (a *Adapter) Stop() {
	if a.cancel != nil {
		a.cancel()
		a.wg.Wait()
	}
	a.close()
	log.Printf("influxdb3[%s]: stopped (written %d points, %d records outside routes)", a.entry.Name, a.written.Load(), a.dropped.Load())
}

func (a *Adapter) work(ctx context.Context, cons jetstream.Consumer, id int) {
	defer a.wg.Done()
	for ctx.Err() == nil {
		batch, err := cons.Fetch(a.batchSize, jetstream.FetchMaxWait(a.flushWait))
		if err != nil {
			if ctx.Err() == nil {
				log.Printf("influxdb3[%s] worker %d: fetch: %v", a.entry.Name, id, err)
				time.Sleep(time.Second)
			}
			continue
		}
		routes := a.routes.Load()
		var points []*influxdb3.Point
		var msgs []jetstream.Msg
		for msg := range batch.Messages() {
			var p proto.DecodedPayload
			if err := json.Unmarshal(msg.Data(), &p); err != nil {
				log.Printf("influxdb3[%s]: dropping malformed payload: %v", a.entry.Name, err)
				_ = msg.Term()
				continue
			}
			for _, rec := range p.Records {
				if routes.Match(p.Org, p.Team, p.Device, p.Visibility, rec.SensorType) {
					points = append(points, a.point(p, rec))
				} else {
					a.dropped.Add(1)
				}
			}
			msgs = append(msgs, msg)
		}
		if len(msgs) == 0 {
			continue
		}
		if len(points) > 0 {
			wctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			t0 := time.Now()
			err := a.client.WritePoints(wctx, points)
			cancel()
			mWrite.Since(t0)
			if err != nil {
				mWriteErrors.Inc()
				log.Printf("influxdb3[%s] worker %d: write of %d points failed, nak'ing %d msgs: %v", a.entry.Name, id, len(points), len(msgs), err)
				for _, m := range msgs {
					_ = m.NakWithDelay(5 * time.Second)
				}
				continue
			}
			a.written.Add(int64(len(points)))
			mPoints.Add(float64(len(points)))
		}
		for _, m := range msgs {
			_ = m.Ack()
		}
	}
}

// Metrics (DECISIONS.md D52), summed over every output service this process runs (no per-service
// label: service names are tenant configuration).
var (
	mPoints      = obs.NewCounter("zc8_output_points_written_total", "Points written to InfluxDB.")
	mWriteErrors = obs.NewCounter("zc8_output_write_errors_total", "Failed InfluxDB batch writes (the batch is nak'd and retried).")
	mWrite       = obs.NewHistogram("zc8_output_write_seconds", "InfluxDB batch write duration.", nil)
)

func (a *Adapter) point(p proto.DecodedPayload, r proto.SensorRecord) *influxdb3.Point {
	pt := influxdb3.NewPointWithMeasurement(a.measurement).
		SetTag("sensor_type", r.SensorType).
		SetTag("device_model", r.DeviceModel).
		SetTag("device_id", p.Device).
		SetTag("org", p.Org).
		SetTag("team", p.Team).
		SetTimestamp(p.Timestamp)
	if r.Provider != "" {
		pt = pt.SetTag("provider", r.Provider)
	}
	if r.DevEUI != "" {
		pt = pt.SetTag("dev_eui", r.DevEUI)
	}
	if r.SensorID != "" {
		pt = pt.SetTag("sensor_id", r.SensorID)
	}
	if r.AssetID != "" {
		pt = pt.SetTag("asset_id", r.AssetID)
	}
	switch r.ValueType {
	case "float":
		if r.ValueFloat != nil {
			pt = pt.SetDoubleField("value_float", *r.ValueFloat)
		}
	case "int":
		if r.ValueInt != nil {
			pt = pt.SetIntegerField("value_int", *r.ValueInt)
		}
	case "bool":
		if r.ValueBool != nil {
			pt = pt.SetBooleanField("value_bool", *r.ValueBool)
		}
	}
	return pt
}
