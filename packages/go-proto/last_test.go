package proto

import (
	"testing"
	"time"
)

func rec(st string, v float64) SensorRecord {
	return SensorRecord{SensorType: st, ValueType: "float", ValueFloat: &v}
}

func val(s LastState, st string) (float64, time.Time, bool) {
	for _, r := range s.Records {
		if r.SensorType == st {
			return *r.ValueFloat, s.Times[st], true
		}
	}
	return 0, time.Time{}, false
}

func TestMergeKeepsTypesFromEarlierMessages(t *testing.T) {
	t0 := time.Date(2026, 11, 19, 12, 0, 0, 0, time.UTC)
	s, _ := LastState{}.Merge(LastState{Timestamp: t0, Records: []SensorRecord{rec("power_p_total", 1500), rec("energy_a_plus", 10)}})
	s, changed := s.Merge(LastState{Timestamp: t0.Add(time.Minute), Records: []SensorRecord{rec("voltage_u1", 220)}})
	if !changed || len(s.Records) != 3 || !s.Timestamp.Equal(t0.Add(time.Minute)) {
		t.Fatalf("want 3 records at t0+1m, got %+v", s)
	}
	if v, at, ok := val(s, "power_p_total"); !ok || v != 1500 || !at.Equal(t0) {
		t.Fatalf("power kept with its own time: %v %v %v", v, at, ok)
	}
}

func TestMergeOlderMessageNeverOverwrites(t *testing.T) {
	t0 := time.Date(2026, 11, 19, 12, 0, 0, 0, time.UTC)
	s, _ := LastState{}.Merge(LastState{Timestamp: t0, Records: []SensorRecord{rec("power_p_total", 1500)}})
	// A backfilled (older) message: its power is stale, its new type is still news.
	s, changed := s.Merge(LastState{Timestamp: t0.Add(-time.Hour), Records: []SensorRecord{rec("power_p_total", 900), rec("frequency", 60)}})
	if !changed {
		t.Fatal("frequency was new")
	}
	if v, _, _ := val(s, "power_p_total"); v != 1500 {
		t.Fatalf("older power overwrote newer: %v", v)
	}
	if !s.Timestamp.Equal(t0) {
		t.Fatalf("timestamp moved backwards: %v", s.Timestamp)
	}
	if _, changed := s.Merge(LastState{Timestamp: t0, Records: []SensorRecord{rec("power_p_total", 1)}}); changed {
		t.Fatal("same-time duplicate must not rewrite")
	}
}

func TestMergeLegacyStateWithoutTimes(t *testing.T) {
	t0 := time.Date(2026, 11, 19, 12, 0, 0, 0, time.UTC)
	legacy := LastState{Timestamp: t0, Records: []SensorRecord{rec("power_p_total", 1500)}}
	s, changed := legacy.Merge(LastState{Timestamp: t0.Add(-time.Minute), Records: []SensorRecord{rec("power_p_total", 1)}})
	if changed || len(s.Records) != 1 {
		t.Fatalf("legacy records count as of Timestamp: %+v", s)
	}
}
