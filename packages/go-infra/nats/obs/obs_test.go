package obs

import (
	"strings"
	"testing"
)

func TestText(t *testing.T) {
	service = "test"
	c := NewCounter("zc8_test_total", "A test counter.", "outcome")
	c.Inc("ok")
	c.Add(2, "ok")
	c.Inc("error")
	h := NewHistogram("zc8_test_seconds", "A test histogram.", []float64{0.1, 1})
	h.Observe(0.05)
	h.Observe(0.5)
	GaugeFunc("zc8_test_gauge", "A gauge.", func() float64 { return 7 })
	out := Text()
	for _, want := range []string{
		`zc8_test_total{service="test",outcome="ok"} 3`,
		`zc8_test_total{service="test",outcome="error"} 1`,
		`zc8_test_seconds_bucket{service="test",le="0.1"} 1`,
		`zc8_test_seconds_bucket{service="test",le="1"} 2`,
		`zc8_test_seconds_bucket{service="test",le="+Inf"} 2`,
		`zc8_test_seconds_count{service="test"} 2`,
		`zc8_test_gauge{service="test"} 7`,
		`# TYPE zc8_test_total counter`,
		`zc8_build_info{service="test"`,
	} {
		if !strings.Contains(out, want) {
			t.Errorf("missing %q in\n%s", want, out)
		}
	}
}

func TestReady(t *testing.T) {
	Ready("x", func() error { return nil })
	if f := failing(); len(f) != 0 {
		t.Fatal(f)
	}
}
