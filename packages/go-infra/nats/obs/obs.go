// Package obs is the Go services' observability endpoint (DECISIONS.md D52): Prometheus metrics,
// liveness and readiness on one small HTTP listener, standard library only (no client_golang:
// every service image builds from a minimal go.work, and the text format is ~100 lines).
//
//	METRICS_ADDR   listen address (default ":9464"; "off" disables it)
//	GET /metrics   Prometheus text format: the service's own metrics + Go runtime + build info
//	GET /healthz   liveness: the process answers (never checks dependencies -- a NATS blip must
//	               not make every replica fail liveness at once)
//	GET /readyz    readiness: every registered check passes (e.g. the NATS connection is up)
//
// Label rule (D52): bounded values only -- service, model, outcome, status class. Never org,
// device, user or token ids.
package obs

import (
	"fmt"
	"log"
	"math"
	"net/http"
	"os"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

var (
	mu      sync.Mutex
	metrics []metric
	checks  = map[string]func() error{}
	service = "unknown"
	started = time.Now()
	once    sync.Once
	version = "dev"
)

type metric interface {
	write(b *strings.Builder)
}

// ── Counters / gauges with labels ───────────────────────────────────────────────────────────────

type series struct {
	labels []string
	bits   atomic.Uint64 // float64 bits
}

func (s *series) add(v float64) {
	for {
		old := s.bits.Load()
		if s.bits.CompareAndSwap(old, math.Float64bits(math.Float64frombits(old)+v)) {
			return
		}
	}
}

type vec struct {
	name, help, kind string
	labels           []string
	mu               sync.RWMutex
	byKey            map[string]*series
	fn               func() float64 // gauge func (no labels)
}

func (v *vec) with(values ...string) *series {
	if len(values) != len(v.labels) {
		panic(fmt.Sprintf("obs: %s wants %d labels, got %d", v.name, len(v.labels), len(values)))
	}
	key := strings.Join(values, "\xff")
	v.mu.RLock()
	s := v.byKey[key]
	v.mu.RUnlock()
	if s != nil {
		return s
	}
	v.mu.Lock()
	defer v.mu.Unlock()
	if s = v.byKey[key]; s == nil {
		s = &series{labels: append([]string(nil), values...)}
		v.byKey[key] = s
	}
	return s
}

func (v *vec) write(b *strings.Builder) {
	fmt.Fprintf(b, "# HELP %s %s\n# TYPE %s %s\n", v.name, v.help, v.name, v.kind)
	if v.fn != nil {
		fmt.Fprintf(b, "%s%s %s\n", v.name, labelText([]string{"service"}, []string{service}), num(v.fn()))
		return
	}
	v.mu.RLock()
	list := make([]*series, 0, len(v.byKey))
	for _, s := range v.byKey {
		list = append(list, s)
	}
	v.mu.RUnlock()
	sort.Slice(list, func(i, j int) bool { return strings.Join(list[i].labels, ",") < strings.Join(list[j].labels, ",") })
	for _, s := range list {
		fmt.Fprintf(b, "%s%s %s\n", v.name, labelText(append([]string{"service"}, v.labels...), append([]string{service}, s.labels...)), num(math.Float64frombits(s.bits.Load())))
	}
}

// Counter: a monotonically increasing count (name should end in _total).
type Counter struct{ v *vec }

func NewCounter(name, help string, labels ...string) *Counter {
	c := &Counter{v: &vec{name: name, help: help, kind: "counter", labels: labels, byKey: map[string]*series{}}}
	register(c.v)
	return c
}
func (c *Counter) Inc(labels ...string)            { c.v.with(labels...).add(1) }
func (c *Counter) Add(n float64, labels ...string) { c.v.with(labels...).add(n) }

// Gauge: a value that goes up and down.
type Gauge struct{ v *vec }

func NewGauge(name, help string, labels ...string) *Gauge {
	g := &Gauge{v: &vec{name: name, help: help, kind: "gauge", labels: labels, byKey: map[string]*series{}}}
	register(g.v)
	return g
}
func (g *Gauge) Set(x float64, labels ...string) {
	g.v.with(labels...).bits.Store(math.Float64bits(x))
}
func (g *Gauge) Add(x float64, labels ...string) { g.v.with(labels...).add(x) }

// GaugeFunc: a gauge read when scraped (queue lengths, connection state).
func GaugeFunc(name, help string, fn func() float64) {
	register(&vec{name: name, help: help, kind: "gauge", fn: fn})
}

// ── Histograms ──────────────────────────────────────────────────────────────────────────────────

// DefBuckets: seconds, from 1 ms to 10 s.
var DefBuckets = []float64{0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10}

type hseries struct {
	labels []string
	mu     sync.Mutex
	counts []uint64
	sum    float64
	n      uint64
}

type Histogram struct {
	name, help string
	labels     []string
	buckets    []float64
	mu         sync.RWMutex
	byKey      map[string]*hseries
}

func NewHistogram(name, help string, buckets []float64, labels ...string) *Histogram {
	if buckets == nil {
		buckets = DefBuckets
	}
	h := &Histogram{name: name, help: help, labels: labels, buckets: buckets, byKey: map[string]*hseries{}}
	register(h)
	return h
}

func (h *Histogram) Observe(v float64, labels ...string) {
	key := strings.Join(labels, "\xff")
	h.mu.RLock()
	s := h.byKey[key]
	h.mu.RUnlock()
	if s == nil {
		h.mu.Lock()
		if s = h.byKey[key]; s == nil {
			s = &hseries{labels: append([]string(nil), labels...), counts: make([]uint64, len(h.buckets))}
			h.byKey[key] = s
		}
		h.mu.Unlock()
	}
	s.mu.Lock()
	for i, b := range h.buckets {
		if v <= b {
			s.counts[i]++
		}
	}
	s.sum += v
	s.n++
	s.mu.Unlock()
}

// Since observes the seconds elapsed from t.
func (h *Histogram) Since(t time.Time, labels ...string) {
	h.Observe(time.Since(t).Seconds(), labels...)
}

func (h *Histogram) write(b *strings.Builder) {
	fmt.Fprintf(b, "# HELP %s %s\n# TYPE %s histogram\n", h.name, h.help, h.name)
	h.mu.RLock()
	list := make([]*hseries, 0, len(h.byKey))
	for _, s := range h.byKey {
		list = append(list, s)
	}
	h.mu.RUnlock()
	names := append([]string{"service"}, h.labels...)
	for _, s := range list {
		s.mu.Lock()
		vals := append([]string{service}, s.labels...)
		for i, le := range h.buckets {
			fmt.Fprintf(b, "%s_bucket%s %d\n", h.name, labelText(append(names, "le"), append(vals, num(le))), s.counts[i])
		}
		fmt.Fprintf(b, "%s_bucket%s %d\n", h.name, labelText(append(names, "le"), append(vals, "+Inf")), s.n)
		fmt.Fprintf(b, "%s_sum%s %s\n%s_count%s %d\n", h.name, labelText(names, vals), num(s.sum), h.name, labelText(names, vals), s.n)
		s.mu.Unlock()
	}
}

// ── Registry, endpoint ──────────────────────────────────────────────────────────────────────────

func register(m metric) {
	mu.Lock()
	metrics = append(metrics, m)
	mu.Unlock()
}

// Ready registers a readiness check (name: what it checks, e.g. "nats").
func Ready(name string, check func() error) {
	mu.Lock()
	checks[name] = check
	mu.Unlock()
}

// Serve starts the endpoint once per process (service = the binary's name; ver = its version).
func Serve(svc, ver string) {
	once.Do(func() {
		mu.Lock()
		service, version = svc, ver
		mu.Unlock()
		addr := os.Getenv("METRICS_ADDR")
		if addr == "" {
			addr = ":9464"
		}
		if addr == "off" {
			return
		}
		mux := http.NewServeMux()
		mux.HandleFunc("GET /metrics", func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
			_, _ = w.Write([]byte(Text()))
		})
		mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte("ok\n")) })
		mux.HandleFunc("GET /readyz", func(w http.ResponseWriter, _ *http.Request) {
			if errs := failing(); len(errs) > 0 {
				w.WriteHeader(http.StatusServiceUnavailable)
				_, _ = w.Write([]byte(strings.Join(errs, "\n") + "\n"))
				return
			}
			_, _ = w.Write([]byte("ok\n"))
		})
		srv := &http.Server{Addr: addr, Handler: mux, ReadHeaderTimeout: 5 * time.Second}
		go func() {
			if err := srv.ListenAndServe(); err != nil {
				log.Printf("[obs] metrics endpoint %s: %v", addr, err)
			}
		}()
		log.Printf("[obs] /metrics /healthz /readyz on %s", addr)
	})
}

func failing() []string {
	mu.Lock()
	cs := make(map[string]func() error, len(checks))
	for k, v := range checks {
		cs[k] = v
	}
	mu.Unlock()
	var out []string
	for name, c := range cs {
		if err := c(); err != nil {
			out = append(out, name+": "+err.Error())
		}
	}
	sort.Strings(out)
	return out
}

// Text renders every metric (also used by tests).
func Text() string {
	var b strings.Builder
	mu.Lock()
	list := append([]metric(nil), metrics...)
	mu.Unlock()
	for _, m := range list {
		m.write(&b)
	}
	writeRuntime(&b)
	return b.String()
}

func writeRuntime(b *strings.Builder) {
	var ms runtime.MemStats
	runtime.ReadMemStats(&ms)
	l := labelText([]string{"service"}, []string{service})
	g := func(name, help string, v float64) {
		fmt.Fprintf(b, "# HELP %s %s\n# TYPE %s gauge\n%s%s %s\n", name, help, name, name, l, num(v))
	}
	g("go_goroutines", "Number of goroutines.", float64(runtime.NumGoroutine()))
	g("go_memstats_heap_alloc_bytes", "Heap bytes allocated and in use.", float64(ms.HeapAlloc))
	g("go_memstats_sys_bytes", "Bytes obtained from the OS.", float64(ms.Sys))
	fmt.Fprintf(b, "# HELP go_gc_cycles_total Completed GC cycles.\n# TYPE go_gc_cycles_total counter\ngo_gc_cycles_total%s %d\n", l, ms.NumGC)
	g("process_start_time_seconds", "Start time of the process since the epoch, in seconds.", float64(started.Unix()))
	fmt.Fprintf(b, "# HELP zc8_build_info Build information (always 1).\n# TYPE zc8_build_info gauge\nzc8_build_info%s 1\n",
		labelText([]string{"service", "version", "goversion"}, []string{service, version, runtime.Version()}))
}

func labelText(names, values []string) string {
	if len(names) == 0 {
		return ""
	}
	parts := make([]string, len(names))
	for i, n := range names {
		parts[i] = n + `="` + escape(values[i]) + `"`
	}
	return "{" + strings.Join(parts, ",") + "}"
}

func escape(s string) string {
	return strings.NewReplacer(`\`, `\\`, `"`, `\"`, "\n", `\n`).Replace(s)
}

func num(v float64) string {
	switch {
	case math.IsInf(v, 1):
		return "+Inf"
	case math.IsInf(v, -1):
		return "-Inf"
	case math.IsNaN(v):
		return "NaN"
	}
	return strconv.FormatFloat(v, 'g', -1, 64)
}
