package proto

import "time"

// Merge folds one decoded message (its records, all read at msg.Timestamp) into the device's
// LAST state: per sensor type, the newer reading wins, so out-of-order messages from several
// parser replicas or a backfill never overwrite fresher values, and types a message doesn't carry
// keep their last value. Returns false when nothing changed (no write needed).
func (cur LastState) Merge(msg LastState) (LastState, bool) {
	times := make(map[string]time.Time, len(cur.Records)+len(msg.Records))
	byType := make(map[string]SensorRecord, len(cur.Records)+len(msg.Records))
	order := make([]string, 0, len(cur.Records)+len(msg.Records))
	for _, r := range cur.Records {
		t, ok := cur.Times[r.SensorType]
		if !ok {
			t = cur.Timestamp
		}
		if _, seen := byType[r.SensorType]; !seen {
			order = append(order, r.SensorType)
		}
		byType[r.SensorType] = r
		times[r.SensorType] = t
	}
	changed := false
	for _, r := range msg.Records {
		t, seen := times[r.SensorType]
		if seen && !msg.Timestamp.After(t) {
			continue
		}
		if !seen {
			order = append(order, r.SensorType)
		}
		byType[r.SensorType] = r
		times[r.SensorType] = msg.Timestamp
		changed = true
	}
	if !changed {
		return cur, false
	}
	next := LastState{Timestamp: cur.Timestamp, Records: make([]SensorRecord, 0, len(order)), Times: times}
	if msg.Timestamp.After(next.Timestamp) {
		next.Timestamp = msg.Timestamp
	}
	for _, st := range order {
		next.Records = append(next.Records, byType[st])
	}
	return next, true
}
