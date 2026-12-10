package main

// The data link (D84 §3): the site's own pipeline writes its DATA stream as usual (and its own InfluxDB);
// this relay forwards it to the SaaS -- store and forward through a durable consumer on the site's DATA:
// a message is acked at the site only after the SaaS's JetStream acked it, so while the link is down data
// waits at the site (DATA keeps 72 h) and then flows in order. Nats-Msg-Id is kept, so a quick resend is
// dropped by the SaaS stream's duplicate window (30 s). Resends after that (an ack lost with the link, an agent
// crash between the SaaS's ack and the site's) are caught exactly (D95): messages go out strictly in stream
// order (a failed one is retried in place, never overtaken), each carries Zc8-Site-Stream/Zc8-Site-Seq, and a
// message that may already be there asks the SaaS for that device's last relayed message (direct get) and is
// skipped when its site sequence is at or past ours. The org token and the payload's "org" become
// the site's org on the SaaS (nats-auth only lets a site publish data.{its org}.>); every other field,
// known or not, is passed through as it is.

import (
	"context"
	"encoding/json"
	"log/slog"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/nats-io/nats.go"
	"github.com/nats-io/nats.go/jetstream"
)

const relayConsumer = "zc-agent-uplink"

type relay struct {
	log     *slog.Logger
	filters []string      // what the platform asked for (desired state relay.filters); nothing until then
	changed chan struct{} // a new filter list: the running loop restarts with it
	mu      sync.Mutex
	pending uint64
	oldest  *float64
	relayed uint64
	skipped uint64 // resends found already at the SaaS
	catchup *catchup // D96: gaps the site's stream dropped before they were sent (nil: not tracked)
	lastErr string
}

// startRelay: nothing is relayed until the platform's desired state says what (setFilters) -- a peer
// platform (step 6) shares only part of its data, so "everything until told" would leak.
func startRelay(ctx context.Context, log *slog.Logger, saas *nats.Conn, site siteInfo, url, creds, stream string, cu *catchup) *relay {
	r := &relay{log: log, changed: make(chan struct{}, 1), catchup: cu}
	if cu != nil {
		go cu.run(ctx)
	}
	go func() {
		for delay := 5 * time.Second; ctx.Err() == nil; delay = min(delay*2, 2*time.Minute) {
			r.mu.Lock()
			filters := append([]string(nil), r.filters...)
			r.mu.Unlock()
			if len(filters) == 0 {
				select {
				case <-ctx.Done():
					return
				case <-r.changed:
					delay = 5 * time.Second
					continue
				}
			}
			rctx, cancel := context.WithCancel(ctx)
			go func() {
				select {
				case <-r.changed:
					cancel()
				case <-rctx.Done():
				}
			}()
			err := r.run(rctx, saas, site, url, creds, stream, filters)
			restarted := rctx.Err() != nil && ctx.Err() == nil
			cancel()
			if restarted {
				log.Info("relay: new filters", "filters", r.current())
				delay = 5 * time.Second
				continue
			}
			r.setErr(err)
			if ctx.Err() != nil {
				return
			}
			log.Warn("relay stopped, restarting", "err", err, "in", delay)
			select {
			case <-ctx.Done():
				return
			case <-time.After(delay):
			}
		}
	}()
	return r
}

func (r *relay) current() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]string(nil), r.filters...)
}

// setFilters: the platform's relay.filters; a change restarts the loop with them.
func (r *relay) setFilters(f []string) {
	r.mu.Lock()
	same := strings.Join(f, "|") == strings.Join(r.filters, "|")
	r.filters = append([]string(nil), f...)
	r.mu.Unlock()
	if !same {
		select {
		case r.changed <- struct{}{}:
		default:
		}
	}
}

func (r *relay) setErr(err error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if err == nil {
		r.lastErr = ""
	} else {
		r.lastErr = err.Error()
	}
}

func (r *relay) backlog() map[string]any {
	r.mu.Lock()
	defer r.mu.Unlock()
	out := map[string]any{"pending": r.pending, "relayed": r.relayed, "skipped": r.skipped, "oldestS": r.oldest}
	if r.catchup != nil {
		out["catchup"] = r.catchup.status()
	}
	if r.lastErr != "" {
		out["error"] = r.lastErr
	}
	return out
}

func (r *relay) run(ctx context.Context, saas *nats.Conn, site siteInfo, url, creds, stream string, filters []string) error {
	opts := []nats.Option{nats.Name("zc-agent relay"), nats.MaxReconnects(-1)}
	if creds != "" {
		opts = append(opts, nats.UserCredentials(creds))
	}
	local, err := nats.Connect(url, opts...)
	if err != nil {
		return err
	}
	defer local.Close()
	ljs, err := jetstream.New(local)
	if err != nil {
		return err
	}
	sjs, err := jetstream.New(saas)
	if err != nil {
		return err
	}
	str, err := ljs.Stream(ctx, stream)
	if err != nil {
		return err
	}
	streamID := strconv.FormatInt(str.CachedInfo().Created.UnixNano(), 36) // a recreated stream restarts its sequences
	cfg := jetstream.ConsumerConfig{
		Durable:        relayConsumer,
		Description:    "zc-agent: store-and-forward to the zc8 SaaS (D84)",
		FilterSubjects: filters,
		AckPolicy:      jetstream.AckExplicitPolicy,
		DeliverPolicy:  jetstream.DeliverAllPolicy,
		AckWait:        time.Minute,
		MaxAckPending:  1000,
	}
	// Strict order across restarts: a previous run may have left messages delivered but not acked (some of them
	// already at the SaaS). The consumer is recreated from the first unacked one, so nothing newer overtakes
	// them; everything up to what was delivered (uncertain) is checked against the SaaS before sending.
	var uncertain uint64
	if old, err := ljs.Consumer(ctx, stream, relayConsumer); err == nil {
		if info, err := old.Info(ctx); err == nil {
			uncertain = info.Delivered.Stream
			if err := ljs.DeleteConsumer(ctx, stream, relayConsumer); err != nil {
				return err
			}
			cfg.DeliverPolicy, cfg.OptStartSeq = jetstream.DeliverByStartSequencePolicy, info.AckFloor.Stream+1
		}
	}
	cons, err := ljs.CreateOrUpdateConsumer(ctx, stream, cfg)
	if err != nil {
		return err
	}
	r.log.Info("relay running", "stream", stream, "consumer", relayConsumer)
	lastInfo := time.Time{}
	for ctx.Err() == nil {
		if time.Since(lastInfo) > 15*time.Second {
			r.refresh(ctx, cons, str)
			lastInfo = time.Now()
		}
		if !saas.IsConnected() {
			time.Sleep(2 * time.Second)
			continue
		}
		batch, err := cons.Fetch(200, jetstream.FetchMaxWait(5*time.Second))
		if err != nil {
			return err
		}
		for m := range batch.Messages() {
			md, err := m.Metadata()
			if err != nil {
				return err
			}
			maybeSent := md.Sequence.Stream <= uncertain || md.NumDelivered > 1
			if r.catchup != nil {
				r.catchup.next(streamID, md.Sequence.Stream, md.Timestamp, len(filters) == 1 && filters[0] == "data.>")
			}
			// retried in place until the SaaS takes it: a later message must never overtake it (see the top)
			for wait := 2 * time.Second; ; wait = min(wait*2, 30*time.Second) {
				err := r.forward(ctx, saas, sjs, site, streamID, m, md.Sequence.Stream, maybeSent)
				if err == nil {
					break
				}
				maybeSent = true // the SaaS may have stored it and only the ack was lost
				r.setErr(err)
				r.log.Warn("relay: the SaaS didn't take a message, retrying", "err", err, "in", wait)
				_ = m.InProgress()
				select {
				case <-ctx.Done():
					return ctx.Err()
				case <-time.After(wait):
				}
				_ = m.InProgress()
			}
			_ = m.Ack()
			r.mu.Lock()
			r.relayed++
			r.lastErr = ""
			r.mu.Unlock()
		}
		if err := batch.Error(); err != nil && err != jetstream.ErrNoMessages && !strings.Contains(err.Error(), "timeout") {
			return err
		}
	}
	return ctx.Err()
}

func (r *relay) refresh(ctx context.Context, cons jetstream.Consumer, str jetstream.Stream) {
	info, err := cons.Info(ctx)
	if err != nil {
		return
	}
	var oldest *float64
	if info.NumPending+uint64(info.NumAckPending) > 0 && str != nil {
		if m, err := str.GetMsg(ctx, info.AckFloor.Stream+1); err == nil {
			s := time.Since(m.Time).Seconds()
			oldest = &s
		}
	}
	r.mu.Lock()
	r.pending = info.NumPending + uint64(info.NumAckPending)
	r.oldest = oldest
	r.mu.Unlock()
}

func (r *relay) forward(ctx context.Context, saas *nats.Conn, sjs jetstream.JetStream, site siteInfo, streamID string, m jetstream.Msg, seq uint64, maybeSent bool) error {
	out := rewrite(m.Subject(), m.Data(), m.Headers(), site)
	if out == nil {
		return nil // not a data record: skip (acked)
	}
	out.Header.Set(hdrSiteStream, streamID)
	out.Header.Set(hdrSiteSeq, strconv.FormatUint(seq, 10))
	if maybeSent {
		// the device's last message in the SaaS's DATA (direct get, last by subject; 404 = none)
		last, err := saas.Request("$JS.API.DIRECT.GET.DATA."+out.Subject, nil, 10*time.Second)
		if err != nil {
			return err
		}
		if last.Header.Get("Status") == "" && alreadyRelayed(last.Header, streamID, seq) {
			r.mu.Lock()
			r.skipped++
			r.mu.Unlock()
			return nil
		}
	}
	pctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	_, err := sjs.PublishMsg(pctx, out)
	return err
}

const (
	hdrSiteStream = "Zc8-Site-Stream"
	hdrSiteSeq    = "Zc8-Site-Seq"
)

// alreadyRelayed: the SaaS's last message for a device came from the same site stream at or past seq -- the
// relay sends each device's messages in order, so seq is already there.
func alreadyRelayed(last nats.Header, streamID string, seq uint64) bool {
	if last.Get(hdrSiteStream) != streamID {
		return false
	}
	n, err := strconv.ParseUint(last.Get(hdrSiteSeq), 10, 64)
	return err == nil && n >= seq
}

// rewrite: the site's record as the SaaS takes it -- the org token and "org" become the site's SaaS org,
// everything else (other fields, headers, Nats-Msg-Id) is kept. nil = not a data record.
func rewrite(subject string, data []byte, hdr nats.Header, site siteInfo) *nats.Msg {
	tokens := strings.Split(subject, ".")
	if len(tokens) < 5 || tokens[0] != "data" {
		return nil
	}
	tokens[1] = site.OrgID
	var payload map[string]any
	if json.Unmarshal(data, &payload) == nil {
		payload["org"] = site.OrgID
		data, _ = json.Marshal(payload)
	}
	out := nats.NewMsg(strings.Join(tokens, "."))
	out.Data = data
	for k, v := range hdr {
		out.Header[k] = v
	}
	if out.Header.Get(nats.MsgIdHdr) == "" {
		if id, _ := payload["event_id"].(string); id != "" {
			out.Header.Set(nats.MsgIdHdr, id)
		}
	}
	out.Header.Set("Zc8-Site", site.ID)
	return out
}
