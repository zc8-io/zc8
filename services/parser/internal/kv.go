// KV update helpers: several parser replicas pull from the same durable consumer concurrently
// (apps/docs/src/content/docs/engineering/nats-design.md §3: "per-device order is not guaranteed across parser replicas"), so a
// read-then-write against LAST/GAPS races unless retried under revision-checked CAS.
package internal

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/nats-io/nats.go/jetstream"

	proto "github.com/zc8-io/zc8/packages/go-proto"
)

const maxCASAttempts = 10

// casUpdate reads the current value for key (treating "not found" as the zero value),
// applies mutate, and writes the result back with Create (if absent) or Update-at-revision (if
// present), retrying on a concurrent writer winning the race.
func casUpdate[T any](ctx context.Context, kv jetstream.KeyValue, key string, mutate func(T) (T, bool)) error {
	for attempt := 0; attempt < maxCASAttempts; attempt++ {
		var cur T
		revision := uint64(0)
		entry, err := kv.Get(ctx, key)
		switch {
		case err == nil:
			if jerr := json.Unmarshal(entry.Value(), &cur); jerr != nil {
				return jerr
			}
			revision = entry.Revision()
		case errors.Is(err, jetstream.ErrKeyNotFound):
			// cur stays zero value, revision 0 means "create"
		default:
			return err
		}

		next, changed := mutate(cur)
		if !changed {
			return nil
		}
		raw, err := json.Marshal(next)
		if err != nil {
			return err
		}

		if revision == 0 {
			if _, err := kv.Create(ctx, key, raw); err == nil {
				return nil
			} else if errors.Is(err, jetstream.ErrKeyExists) {
				continue // someone else created it first; retry as an update
			} else {
				return err
			}
		}
		if _, err := kv.Update(ctx, key, raw, revision); err == nil {
			return nil
		} else if errors.Is(err, jetstream.ErrKeyRevisionMismatch) {
			continue
		} else {
			return err
		}
	}
	return errors.New("casUpdate: exhausted retries")
}

// UpdateGaps folds seq into the device's GapsState, retrying on concurrent writers.
func UpdateGaps(ctx context.Context, kv jetstream.KeyValue, org, device string, seq uint64) error {
	return casUpdate(ctx, kv, org+"."+device, func(cur proto.GapsState) (proto.GapsState, bool) {
		return cur.Apply(seq), true
	})
}

// UpdateLast folds one message into the device's LAST value: per sensor type the newer reading
// wins (proto.LastState.Merge), so types a message doesn't carry keep their last value.
func UpdateLast(ctx context.Context, kv jetstream.KeyValue, org, device string, payload proto.LastState) error {
	return casUpdate(ctx, kv, org+"."+device, func(cur proto.LastState) (proto.LastState, bool) {
		return cur.Merge(payload)
	})
}
