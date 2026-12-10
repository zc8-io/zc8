package proto

import (
	"reflect"
	"testing"
)

func TestGapsStateApply(t *testing.T) {
	var g GapsState

	g = g.Apply(1)
	g = g.Apply(2)
	g = g.Apply(3)
	if g.LastSeq != 3 || len(g.Gaps) != 0 {
		t.Fatalf("after 1,2,3: got %+v", g)
	}

	// --drop: 4 and 5 skipped, 6 arrives next.
	g = g.Apply(6)
	if g.LastSeq != 6 || !reflect.DeepEqual(g.Gaps, [][2]uint64{{4, 5}}) {
		t.Fatalf("after skip to 6: got %+v", g)
	}

	// backfill closes the interior of the gap first.
	g = g.Apply(5)
	if !reflect.DeepEqual(g.Gaps, [][2]uint64{{4, 4}}) {
		t.Fatalf("after backfilling 5: got %+v", g)
	}
	g = g.Apply(4)
	if len(g.Gaps) != 0 {
		t.Fatalf("after backfilling 4: expected no gaps, got %+v", g)
	}

	// duplicate of the last seq is a no-op.
	g = g.Apply(6)
	if g.LastSeq != 6 || len(g.Gaps) != 0 {
		t.Fatalf("after duplicate 6: got %+v", g)
	}

	// a wider gap, backfilled from the middle, splits into two ranges.
	g = g.Apply(12)
	if !reflect.DeepEqual(g.Gaps, [][2]uint64{{7, 11}}) {
		t.Fatalf("after skip to 12: got %+v", g)
	}
	g = g.Apply(9)
	if !reflect.DeepEqual(g.Gaps, [][2]uint64{{7, 8}, {10, 11}}) {
		t.Fatalf("after backfilling 9: got %+v", g)
	}
}
