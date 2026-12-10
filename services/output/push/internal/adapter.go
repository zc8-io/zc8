package internal

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"sync"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/nats-io/nats.go"
	"github.com/nats-io/nats.go/jetstream"

	infranats "github.com/zc8-io/zc8/packages/go-infra/nats"
	"github.com/zc8-io/zc8/packages/go-infra/secrets"
	integration "github.com/zc8-io/zc8/packages/go-integration"
	proto "github.com/zc8-io/zc8/packages/go-proto"
)

// Sink delivers a batch somewhere outside zc8. An error = nothing in the batch counts as
// delivered: the messages are nak'ed and JetStream redelivers them later (DATA keeps 72 h), so a
// receiver that is down for a while loses nothing.
type Sink interface {
	Open(ctx context.Context) error
	Deliver(ctx context.Context, events []Event) error
	Close()
	Describe() string
}

type Deps struct {
	NATS infranats.Config // Creds = sentinel creds file
	Pool *pgxpool.Pool
	Box  *secrets.Box
}

// Same shape as services/output/data-influxdb3: the service's own NATS identity (only its routed
// sources, checked by the server), one durable consumer per granted org, a fetch-deliver-ack loop.
type Adapter struct {
	kind   string
	entry  integration.Entry
	deps   Deps
	sink   Sink
	routes atomic.Pointer[integration.Routes]
	batch  int
	wait   time.Duration
	nc     *nats.Conn
	cancel context.CancelFunc
	wg     sync.WaitGroup

	delivered atomic.Int64
	failed    atomic.Int64
}

func NewFactory(kind string, deps Deps, newSink func(e integration.Entry, box *secrets.Box) (Sink, error)) integration.Factory {
	return func(e integration.Entry, routes *integration.Routes) (integration.Adapter, error) {
		sink, err := newSink(e, deps.Box)
		if err != nil {
			return nil, err
		}
		a := &Adapter{kind: kind, entry: e, deps: deps, sink: sink, batch: max(1, integration.Int(e.Config, "batch_size", 200)), wait: 2 * time.Second}
		a.routes.Store(routes)
		return a, nil
	}
}

func (a *Adapter) SetRoutes(r *integration.Routes) { a.routes.Store(r) }

func (a *Adapter) Start(ctx context.Context) error {
	routes := a.routes.Load()
	if len(routes.Grants) == 0 {
		log.Printf("%s[%s]: no sources routed to this service, idle", a.kind, a.entry.Name)
		return nil
	}
	if err := a.sink.Open(ctx); err != nil {
		return err
	}
	svcToken, err := integration.ServiceToken(ctx, a.deps.Pool, a.deps.Box, a.entry.ID)
	if err != nil {
		a.sink.Close()
		return err
	}
	a.nc, err = infranats.Connect(a.deps.NATS, "svc", a.entry.Token(), nats.Token(svcToken), nats.CustomInboxPrefix("_INBOX_"+a.entry.Token()))
	if err != nil {
		a.sink.Close()
		return fmt.Errorf("nats connect as service: %w", err)
	}
	js, err := jetstream.New(a.nc)
	if err != nil {
		a.close()
		return err
	}
	runCtx, cancel := context.WithCancel(ctx)
	a.cancel = cancel
	for _, g := range routes.Grants {
		cons, err := js.CreateOrUpdateConsumer(ctx, "DATA", jetstream.ConsumerConfig{
			Durable: g.Consumer(a.entry.Token()), FilterSubject: g.Filter,
			AckPolicy: jetstream.AckExplicitPolicy, AckWait: 60 * time.Second, MaxAckPending: a.batch * 2,
			// A new webhook starts with what arrives from now on, not the stream's last 72 h.
			DeliverPolicy: jetstream.DeliverNewPolicy,
		})
		if err != nil {
			cancel()
			a.wg.Wait()
			a.close()
			return fmt.Errorf("consumer for %s: %w", g.Filter, err)
		}
		a.wg.Add(1)
		go a.work(runCtx, cons)
	}
	log.Printf("%s[%s]: -> %s as svc:%s, %d consumer(s) %v", a.kind, a.entry.Name, a.sink.Describe(), a.entry.Token(), len(routes.Grants), routes.Filters)
	return nil
}

func (a *Adapter) close() {
	if a.nc != nil {
		_ = a.nc.Drain()
	}
	a.sink.Close()
}

func (a *Adapter) Stop() {
	if a.cancel != nil {
		a.cancel()
		a.wg.Wait()
	}
	a.close()
	log.Printf("%s[%s]: stopped (delivered %d events, %d failed batches)", a.kind, a.entry.Name, a.delivered.Load(), a.failed.Load())
}

// Retry delay grows with each redelivery of the same batch: 5 s, 10 s, ... up to 5 min.
func backoff(delivered uint64) time.Duration {
	d := time.Duration(5<<min(delivered-1, 6)) * time.Second
	return min(d, 5*time.Minute)
}

func (a *Adapter) work(ctx context.Context, cons jetstream.Consumer) {
	defer a.wg.Done()
	for ctx.Err() == nil {
		batch, err := cons.Fetch(a.batch, jetstream.FetchMaxWait(a.wait))
		if err != nil {
			if ctx.Err() == nil {
				time.Sleep(time.Second)
			}
			continue
		}
		routes := a.routes.Load()
		var events []Event
		var msgs []jetstream.Msg
		for msg := range batch.Messages() {
			var p proto.DecodedPayload
			if err := json.Unmarshal(msg.Data(), &p); err != nil {
				_ = msg.Term()
				continue
			}
			if e := ToEvent(p, func(st string) bool { return routes.Match(p.Org, p.Team, p.Device, p.Visibility, st) }); e != nil {
				events = append(events, *e)
			}
			msgs = append(msgs, msg)
		}
		if len(msgs) == 0 {
			continue
		}
		if len(events) > 0 {
			dctx, cancel := context.WithTimeout(ctx, 60*time.Second)
			err := a.sink.Deliver(dctx, events)
			cancel()
			if err != nil {
				a.failed.Add(1)
				meta, _ := msgs[0].Metadata()
				delay := 5 * time.Second
				if meta != nil {
					delay = backoff(meta.NumDelivered)
				}
				log.Printf("%s[%s]: delivery of %d events failed, retrying in %s: %v", a.kind, a.entry.Name, len(events), delay, err)
				for _, m := range msgs {
					_ = m.NakWithDelay(delay)
				}
				continue
			}
			a.delivered.Add(int64(len(events)))
		}
		for _, m := range msgs {
			_ = m.Ack()
		}
	}
}
