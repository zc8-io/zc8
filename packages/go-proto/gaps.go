package proto

import "sort"

// Apply folds a newly observed sequence number into GapsState and returns the updated state.
// Pure function (no I/O) so the parser's KV-revision CAS retry loop can call it against
// whatever the current KV value happens to be on each attempt.
func (g GapsState) Apply(seq uint64) GapsState {
	switch {
	case seq == g.LastSeq+1:
		g.LastSeq = seq
		return g.closeGapsUpTo(seq)
	case seq > g.LastSeq+1:
		if g.LastSeq > 0 || len(g.Gaps) > 0 {
			g.Gaps = append(g.Gaps, [2]uint64{g.LastSeq + 1, seq - 1})
		}
		g.LastSeq = seq
		return g
	default: // seq <= g.LastSeq: a duplicate or a backfill filling a known gap
		return g.closeGapsUpTo(seq)
	}
}

// closeGapsUpTo removes seq from any gap range it falls inside, splitting the range if seq is
// a strict interior point.
func (g GapsState) closeGapsUpTo(seq uint64) GapsState {
	out := make([][2]uint64, 0, len(g.Gaps))
	for _, r := range g.Gaps {
		switch {
		case seq < r[0] || seq > r[1]:
			out = append(out, r)
		case seq == r[0] && seq == r[1]:
			// fully closed, drop it
		case seq == r[0]:
			out = append(out, [2]uint64{r[0] + 1, r[1]})
		case seq == r[1]:
			out = append(out, [2]uint64{r[0], r[1] - 1})
		default:
			out = append(out, [2]uint64{r[0], seq - 1}, [2]uint64{seq + 1, r[1]})
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i][0] < out[j][0] })
	g.Gaps = out
	return g
}
