package internal

// The writer (D89): one durable consumer "out-lake" on all of DATA (the "outputs" NATS user), readings buffered
// and committed as one Iceberg snapshot every FlushEvery or FlushRows, then acked. The stream sequence of the
// last committed message is stored on the table (property zc8.data-seq) in the same commit, so messages
// redelivered after a crash between commit and ack are recognised and skipped -- nothing is written twice.
// Run ONE writer: it is the only process appending live data.

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"strconv"
	"sync"
	"time"

	"github.com/apache/iceberg-go"
	"github.com/apache/iceberg-go/catalog/rest"
	"github.com/apache/iceberg-go/table"
	"github.com/nats-io/nats.go/jetstream"

	"github.com/zc8-io/zc8/packages/go-infra/nats/obs"
	proto "github.com/zc8-io/zc8/packages/go-proto"
)

const (
	Consumer   = "out-lake"
	propSeq    = "zc8.data-seq"
	fetchBatch = 1000
)

var (
	mRows      = obs.NewCounter("zc8_lake_rows_written_total", "Readings committed to the lake.")
	mCommits   = obs.NewCounter("zc8_lake_commits_total", "Lake commits (Iceberg snapshots) by the writer.")
	mErrors    = obs.NewCounter("zc8_lake_commit_errors_total", "Failed lake commits (the batch is nak'd and retried).")
	mSkipped   = obs.NewCounter("zc8_lake_redelivered_skipped_total", "Redelivered DATA messages already in the lake.")
	mCommitDur = obs.NewHistogram("zc8_lake_commit_seconds", "Lake commit duration.", nil)
)

type Writer struct {
	Cat        *rest.Catalog
	JS         jetstream.JetStream
	FlushEvery time.Duration
	FlushRows  int
	Log        *slog.Logger
	Lock       *sync.Mutex // shared with maintenance: one commit on the readings table at a time

	tbl       *table.Table
	committed uint64
}

func (w *Writer) Run(ctx context.Context) error {
	t, err := EnsureTable(ctx, w.Cat, Readings, ReadingsSchema(), ptr(ReadingsSpec()))
	if err != nil {
		return err
	}
	w.tbl = t
	w.committed, _ = strconv.ParseUint(t.Properties()[propSeq], 10, 64)
	maxPending := max(w.FlushRows*2, 20000)
	cons, err := w.JS.CreateOrUpdateConsumer(ctx, "DATA", jetstream.ConsumerConfig{
		Durable:       Consumer,
		FilterSubject: "data.>",
		AckPolicy:     jetstream.AckExplicitPolicy,
		AckWait:       w.FlushEvery + 5*time.Minute, // held until the commit
		MaxAckPending: maxPending,
		DeliverPolicy: jetstream.DeliverAllPolicy,
	})
	if err != nil {
		return fmt.Errorf("consumer %s: %w", Consumer, err)
	}
	w.Log.Info("lake writer started", "table", Namespace+"."+Readings, "location", t.Location(), "committed_seq", w.committed, "flush_every", w.FlushEvery.String(), "flush_rows", w.FlushRows)

	var (
		rows   []Row
		msgs   []jetstream.Msg
		maxSeq uint64
		since  = time.Now()
	)
	flush := func() {
		if len(msgs) == 0 {
			since = time.Now()
			return
		}
		if err := w.commit(ctx, rows, maxSeq); err != nil {
			mErrors.Inc()
			w.Log.Error("lake commit failed; nak'ing the batch", "rows", len(rows), "msgs", len(msgs), "err", err)
			for _, m := range msgs {
				_ = m.NakWithDelay(30 * time.Second)
			}
		} else {
			for _, m := range msgs {
				_ = m.Ack()
			}
		}
		rows, msgs, since = rows[:0], msgs[:0], time.Now()
	}
	for ctx.Err() == nil {
		wait := max(time.Second, min(5*time.Second, w.FlushEvery-time.Since(since)))
		batch, err := cons.Fetch(fetchBatch, jetstream.FetchMaxWait(wait))
		if err != nil {
			if ctx.Err() == nil {
				w.Log.Warn("fetch", "err", err)
				time.Sleep(time.Second)
			}
			continue
		}
		for m := range batch.Messages() {
			md, err := m.Metadata()
			if err != nil {
				_ = m.Term()
				continue
			}
			seq := md.Sequence.Stream
			if seq <= w.committed {
				mSkipped.Inc()
				_ = m.Ack()
				continue
			}
			var p proto.DecodedPayload
			if err := json.Unmarshal(m.Data(), &p); err != nil {
				w.Log.Warn("dropping malformed DATA message", "seq", seq, "err", err)
				_ = m.Term()
				continue
			}
			rows = append(rows, FromPayload(p)...)
			msgs = append(msgs, m)
			maxSeq = max(maxSeq, seq)
		}
		if len(rows) >= w.FlushRows || len(msgs) >= maxPending*8/10 || time.Since(since) >= w.FlushEvery {
			flush()
		}
	}
	// shutting down: commit what is held (a fresh context: the run context is cancelled)
	cctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	ctx = cctx
	flush()
	return nil
}

func (w *Writer) commit(ctx context.Context, rows []Row, maxSeq uint64) error {
	w.Lock.Lock()
	defer w.Lock.Unlock()
	t0 := time.Now()
	props := iceberg.Properties{propSeq: strconv.FormatUint(maxSeq, 10)}
	var (
		t   *table.Table
		err error
	)
	if len(rows) == 0 { // only progress (e.g. messages with no records)
		tx := w.tbl.NewTransaction()
		if err = tx.SetProperties(props); err == nil {
			t, err = tx.Commit(ctx)
		}
	} else {
		t, err = Append(ctx, w.Cat, w.tbl, rows, props, iceberg.Properties{"zc8.source": "data"})
	}
	if err != nil {
		// reload: another commit (maintenance, backfill) may have moved the table on
		if nt, lerr := w.Cat.LoadTable(ctx, w.tbl.Identifier()); lerr == nil {
			w.tbl = nt
		}
		return err
	}
	w.tbl, w.committed = t, maxSeq
	mCommits.Inc()
	mRows.Add(float64(len(rows)))
	mCommitDur.Since(t0)
	w.Log.Info("lake commit", "rows", len(rows), "seq", maxSeq, "took", time.Since(t0).Round(time.Millisecond).String())
	return nil
}

// Refresh: maintenance moved the table on; the writer continues from the new version.
func (w *Writer) Refresh(t *table.Table) { w.tbl = t }

// FromPayload: a DATA message's readings as lake rows.
func FromPayload(p proto.DecodedPayload) []Row {
	out := make([]Row, 0, len(p.Records))
	for _, r := range p.Records {
		row := Row{
			Org: UUID(p.Org), Team: UUID(p.Team), Device: UUID(p.Device), SensorType: r.SensorType, DataClass: r.DataClass,
			DeviceModel: r.DeviceModel, Provider: r.Provider, DevEUI: r.DevEUI, AssetID: UUID(r.AssetID), SensorID: UUID(r.SensorID),
			EventID: p.EventID, Time: p.Timestamp,
		}
		switch r.ValueType {
		case "float":
			row.Float = r.ValueFloat
		case "int":
			row.Int = r.ValueInt
		case "bool":
			row.Bool = r.ValueBool
		}
		if row.Float == nil && row.Int == nil && row.Bool == nil {
			continue
		}
		out = append(out, row)
	}
	return out
}

func ptr[T any](v T) *T { return &v }
