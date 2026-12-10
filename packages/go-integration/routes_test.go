package integration

import "testing"

func TestRulesMatch(t *testing.T) {
	own, other := "aa", "bb"
	r := &Routes{Rules: []Rule{
		{Kind: "organization", SourceOrg: own},
		{Kind: "device", SourceOrg: other, CrossOrg: true, Devices: map[string]bool{"d2": true}, SensorTypes: map[string]bool{"air_temp": true}},
	}}
	cases := []struct {
		org, team, dev, vis, st string
		want                    bool
	}{
		{own, "t1", "d1", "t", "anything", true},    // whole own org, any visibility
		{other, "t9", "d2", "p", "air_temp", true},  // other org, public, listed type
		{other, "t9", "d2", "o", "air_temp", false}, // other org but not public
		{other, "t9", "d2", "p", "air_rh", false},   // type not in filter
		{other, "t9", "d3", "p", "air_temp", false}, // other device
		{"cc", "t1", "d1", "p", "air_temp", false},  // unrelated org
	}
	for _, c := range cases {
		if got := r.Match(c.org, c.team, c.dev, c.vis, c.st); got != c.want {
			t.Errorf("Match(%v) = %v, want %v", c, got, c.want)
		}
	}
}
