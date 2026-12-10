// The republish worker: reads a stored chunk, publishes each record to ingest.{org}.{device}
// with Zc8-Backfill: true (so the parser skips rt/pub and only updates DATA/LAST-if-newer/
// GAPS, per apps/docs/src/content/docs/engineering/nats-design.md §7), throttled, waiting for each ack before moving on -- then
// deletes the chunk, marking it done.
package internal

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"strconv"
	"strings"
	"time"

	"github.com/nats-io/nats.go"
	"github.com/nats-io/nats.go/jetstream"
	"golang.org/x/time/rate"

	proto "github.com/zc8-io/zc8/packages/go-proto"
)

// ChunkRecord is one entry in an uploaded chunk's JSON array body -- the device's own SD-card
// record format, simplified to (seq, raw payload).
type ChunkRecord struct {
	Seq uint64 `json:"seq"`
	Raw []byte `json:"raw"`
}

type Worker struct {
	JS      jetstream.JetStream
	Storage *Storage
	Limiter *rate.Limiter
}

// ProcessChunk parses key's stored bytes, republishes every record to
// ingest.{org}.{device}, and deletes the chunk once every record has been acked.
func (w *Worker) ProcessChunk(ctx context.Context, key, org, device string) error {
	data, err := w.Storage.Get(ctx, key)
	if err != nil {
		return fmt.Errorf("read chunk %s: %w", key, err)
	}
	var records []ChunkRecord
	if err := json.Unmarshal(data, &records); err != nil {
		return fmt.Errorf("parse chunk %s: %w", key, err)
	}

	for _, rec := range records {
		if err := w.Limiter.Wait(ctx); err != nil {
			return fmt.Errorf("rate limit wait: %w", err)
		}
		env := proto.IngestEnvelope{
			EventID: fmt.Sprintf("%s-%d", device, rec.Seq), Org: org, Device: device,
			Provider: "upload", Seq: rec.Seq, Raw: rec.Raw, Timestamp: time.Now(),
		}
		raw, err := json.Marshal(env)
		if err != nil {
			return fmt.Errorf("marshal seq %d: %w", rec.Seq, err)
		}
		msg := nats.NewMsg(fmt.Sprintf("ingest.%s.%s", org, device))
		msg.Data = raw
		msg.Header.Set("Nats-Msg-Id", fmt.Sprintf("%s-%d", device, rec.Seq))
		msg.Header.Set("Zc8-Backfill", "true")
		if _, err := w.JS.PublishMsg(ctx, msg); err != nil {
			return fmt.Errorf("publish seq %d: %w", rec.Seq, err)
		}
	}

	if err := w.Storage.Delete(ctx, key); err != nil {
		return fmt.Errorf("delete chunk %s after republish: %w", key, err)
	}
	log.Printf("upload: republished and cleared chunk %s (%d records)", key, len(records))
	return nil
}

// ParseKey splits "{org}/{device}/{firstSeq}-{lastSeq}" back into its org/device parts (used
// when recovering pending chunks found on startup, where ProcessChunk's org/device args
// otherwise come from the request that just stored them).
func ParseKey(key string) (org, device string, ok bool) {
	parts := strings.SplitN(key, "/", 3)
	if len(parts) != 3 {
		return "", "", false
	}
	return parts[0], parts[1], true
}

// ParseIdempotencyKey validates "{device}-{firstSeq}-{lastSeq}" against the device the bearer
// token verified, returning the range for the S3 object key.
func ParseIdempotencyKey(idempotencyKey, device string) (firstSeq, lastSeq uint64, err error) {
	if !strings.HasPrefix(idempotencyKey, device+"-") {
		return 0, 0, fmt.Errorf("idempotency key %q does not match authenticated device %q", idempotencyKey, device)
	}
	rest := strings.TrimPrefix(idempotencyKey, device+"-")
	parts := strings.SplitN(rest, "-", 2)
	if len(parts) != 2 {
		return 0, 0, fmt.Errorf("idempotency key %q is not {device}-{firstSeq}-{lastSeq}", idempotencyKey)
	}
	firstSeq, err = strconv.ParseUint(parts[0], 10, 64)
	if err != nil {
		return 0, 0, fmt.Errorf("invalid firstSeq in %q: %w", idempotencyKey, err)
	}
	lastSeq, err = strconv.ParseUint(parts[1], 10, 64)
	if err != nil {
		return 0, 0, fmt.Errorf("invalid lastSeq in %q: %w", idempotencyKey, err)
	}
	return firstSeq, lastSeq, nil
}
