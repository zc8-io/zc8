package main

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/nats-io/nats.go"
	"github.com/nats-io/nats.go/jetstream"
)

func TestAlreadyRelayed(t *testing.T) {
	h := nats.Header{}
	h.Set(hdrSiteStream, "s1")
	h.Set(hdrSiteSeq, "10")
	for _, c := range []struct {
		stream string
		seq    uint64
		want   bool
	}{{"s1", 9, true}, {"s1", 10, true}, {"s1", 11, false}, {"s2", 5, false}} {
		if got := alreadyRelayed(h, c.stream, c.seq); got != c.want {
			t.Errorf("%s/%d: %v", c.stream, c.seq, got)
		}
	}
	if alreadyRelayed(nats.Header{}, "s1", 1) {
		t.Error("a message without site headers counted as relayed")
	}
}

// TestRelayResendIsExact needs two throwaway JetStream servers (no auth), e.g.
//
//	docker run -d --rm --name relay-site -p 14222:4222 nats:2.12.4-alpine3.22 -js
//	docker run -d --rm --name relay-saas -p 14223:4222 nats:2.12.4-alpine3.22 -js
//	RELAY_IT_SITE=nats://localhost:14222 RELAY_IT_SAAS=nats://localhost:14223 go test -run TestRelayResendIsExact .
//
// A previous agent sent some messages to the SaaS and crashed before acking them at the site; after the
// SaaS's duplicate window, the next run must send each message exactly once, in order.
func TestRelayResendIsExact(t *testing.T) {
	siteURL, saasURL := os.Getenv("RELAY_IT_SITE"), os.Getenv("RELAY_IT_SAAS")
	if siteURL == "" || saasURL == "" {
		t.Skip("RELAY_IT_SITE / RELAY_IT_SAAS not set")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	site := siteInfo{ID: strings.Repeat("5", 32), OrgID: strings.Repeat("b", 32)}
	local, _ := nats.Connect(siteURL)
	saas, _ := nats.Connect(saasURL)
	if local == nil || saas == nil {
		t.Fatal("connect")
	}
	defer local.Close()
	defer saas.Close()
	ljs, _ := jetstream.New(local)
	sjs, _ := jetstream.New(saas)
	_ = ljs.DeleteStream(ctx, "DATA")
	_ = sjs.DeleteStream(ctx, "DATA")
	if _, err := ljs.CreateStream(ctx, jetstream.StreamConfig{Name: "DATA", Subjects: []string{"data.>"}}); err != nil {
		t.Fatal(err)
	}
	if _, err := sjs.CreateStream(ctx, jetstream.StreamConfig{Name: "DATA", Subjects: []string{"data.>"}, Duplicates: time.Second, AllowDirect: true}); err != nil {
		t.Fatal(err)
	}
	pub := func(from, to int) {
		for i := from; i <= to; i++ {
			dev := []string{"d1", "d2"}[i%2]
			m := nats.NewMsg("data.localorg.t.o." + dev)
			m.Data = []byte(fmt.Sprintf(`{"event_id":"e%d","org":"localorg"}`, i))
			m.Header.Set(nats.MsgIdHdr, "e"+strconv.Itoa(i))
			if _, err := ljs.PublishMsg(ctx, m); err != nil {
				t.Fatal(err)
			}
		}
	}
	r := &relay{log: slog.New(slog.NewTextHandler(io.Discard, nil)), changed: make(chan struct{}, 1)}
	runUntil := func(want uint64) {
		rctx, rcancel := context.WithCancel(ctx)
		done := make(chan struct{})
		go func() { _ = r.run(rctx, saas, site, siteURL, "", "DATA", []string{"data.>"}); close(done) }()
		for {
			info, _ := sjs.Stream(ctx, "DATA")
			if info != nil && info.CachedInfo().State.Msgs >= want {
				time.Sleep(500 * time.Millisecond) // any extra (duplicate) would land now
				break
			}
			if ctx.Err() != nil {
				t.Fatal("timeout")
			}
			time.Sleep(100 * time.Millisecond)
		}
		rcancel()
		<-done
	}

	pub(1, 10)
	runUntil(10)

	// the crashed run: 11..16 delivered to the relay's consumer, 11..14 reached the SaaS, none acked at the site
	pub(11, 20)
	cons, _ := ljs.Consumer(ctx, "DATA", relayConsumer)
	batch, err := cons.Fetch(6, jetstream.FetchMaxWait(2*time.Second))
	if err != nil {
		t.Fatal(err)
	}
	str, _ := ljs.Stream(ctx, "DATA")
	streamID := strconv.FormatInt(str.CachedInfo().Created.UnixNano(), 36)
	n := 0
	for m := range batch.Messages() {
		n++
		if n > 4 {
			continue
		}
		md, _ := m.Metadata()
		out := rewrite(m.Subject(), m.Data(), m.Headers(), site)
		out.Header.Set(hdrSiteStream, streamID)
		out.Header.Set(hdrSiteSeq, strconv.FormatUint(md.Sequence.Stream, 10))
		if _, err := sjs.PublishMsg(ctx, out); err != nil {
			t.Fatal(err)
		}
	}
	if n != 6 {
		t.Fatalf("fetched %d", n)
	}
	time.Sleep(1500 * time.Millisecond) // past the SaaS's duplicate window: only the relay's check can stop a resend

	runUntil(20)
	info, _ := sjs.Stream(ctx, "DATA")
	if got := info.CachedInfo().State.Msgs; got != 20 {
		t.Fatalf("SaaS has %d messages, want 20 (each once)", got)
	}
	if r.skipped != 4 {
		t.Fatalf("skipped %d resends, want 4", r.skipped)
	}
	// each device's messages arrived in order
	last := map[string]int{}
	for seq := uint64(1); seq <= 20; seq++ {
		m, err := info.GetMsg(ctx, seq)
		if err != nil {
			t.Fatal(err)
		}
		i, _ := strconv.Atoi(strings.TrimPrefix(m.Header.Get(nats.MsgIdHdr), "e"))
		if i <= last[m.Subject] {
			t.Fatalf("%s: e%d after e%d", m.Subject, i, last[m.Subject])
		}
		last[m.Subject] = i
	}
}

// D96: the site's stream drops records before the relay sent them (the link was down longer than DATA keeps
// them); the relay records the gap for the catch-up files. Same throwaway servers as TestRelayResendIsExact.
func TestRelayRecordsDroppedRecords(t *testing.T) {
	siteURL, saasURL := os.Getenv("RELAY_IT_SITE"), os.Getenv("RELAY_IT_SAAS")
	if siteURL == "" || saasURL == "" {
		t.Skip("RELAY_IT_SITE / RELAY_IT_SAAS not set")
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	site := siteInfo{ID: strings.Repeat("5", 32), OrgID: strings.Repeat("b", 32)}
	local, _ := nats.Connect(siteURL)
	saas, _ := nats.Connect(saasURL)
	defer local.Close()
	defer saas.Close()
	ljs, _ := jetstream.New(local)
	sjs, _ := jetstream.New(saas)
	_ = ljs.DeleteStream(ctx, "DATA")
	_ = sjs.DeleteStream(ctx, "DATA")
	// a site stream that keeps only the last 5 records
	if _, err := ljs.CreateStream(ctx, jetstream.StreamConfig{Name: "DATA", Subjects: []string{"data.>"}, MaxMsgs: 5, Discard: jetstream.DiscardOld}); err != nil {
		t.Fatal(err)
	}
	if _, err := sjs.CreateStream(ctx, jetstream.StreamConfig{Name: "DATA", Subjects: []string{"data.>"}, AllowDirect: true}); err != nil {
		t.Fatal(err)
	}
	pub := func(from, to int) {
		for i := from; i <= to; i++ {
			if _, err := ljs.Publish(ctx, "data.localorg.t.o.d1", []byte(fmt.Sprintf(`{"event_id":"e%d"}`, i))); err != nil {
				t.Fatal(err)
			}
		}
	}
	cu := newCatchup(slog.New(slog.NewTextHandler(io.Discard, nil)), t.TempDir(), "", "", nil)
	r := &relay{log: cu.log, changed: make(chan struct{}, 1), catchup: cu}
	run := func(want uint64) {
		rctx, rcancel := context.WithCancel(ctx)
		done := make(chan struct{})
		go func() { _ = r.run(rctx, saas, site, siteURL, "", "DATA", []string{"data.>"}); close(done) }()
		for ctx.Err() == nil {
			if info, _ := sjs.Stream(ctx, "DATA"); info != nil && info.CachedInfo().State.Msgs >= want {
				break
			}
			time.Sleep(100 * time.Millisecond)
		}
		rcancel()
		<-done
	}
	pub(1, 3)
	run(3)
	if len(cu.st.Gaps) != 0 {
		t.Fatalf("gap before any loss: %v", cu.st.Gaps)
	}
	pub(4, 12) // link down: the site keeps 8..12, 4..7 are gone
	run(8)     // 3 + 8..12
	if len(cu.st.Gaps) != 1 || cu.st.LastSeq != 12 {
		t.Fatalf("gaps %v, last %d", cu.st.Gaps, cu.st.LastSeq)
	}
}
