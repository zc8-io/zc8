// zc8-edge (DECISIONS.md D48): the whole Go pipeline in ONE container for a Raspberry Pi or a
// single VM -- the same service binaries the k8s images ship (parser, outputs -- InfluxDB and
// push (webhooks, MQTT) --, dispatcher, lns, http-adapter, upload, nats-auth), started and supervised by this process. On k8s each runs as
// its own Deployment and scales on its own; here one container, one log stream, one restart policy.
//
// Env:
//
//	ZC8_SERVICES   which to run, comma-separated (default: every binary in ZC8_BIN_DIR)
//	ZC8_BIN_DIR    where the binaries are (default /go/bin)
//	NAME__KEY=v    KEY=v for service NAME only, e.g. PARSER__NATS_CREDS=/creds/parser.creds
//	               (NAME = the binary name upper-cased, '-' -> '_': HTTP_ADAPTER__PORT=8080)
//
// Every other variable is shared by all services. A service that exits is restarted with backoff
// (1 s doubling to 30 s, reset after a minute of uptime); SIGTERM/SIGINT stop them all gracefully
// (each gets the signal and 25 s to drain -- the services flush their batches on shutdown).
package main

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"log"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"
)

func main() {
	log.SetFlags(log.LstdFlags)
	binDir := envOr("ZC8_BIN_DIR", "/go/bin")
	names, err := services(binDir, os.Getenv("ZC8_SERVICES"))
	if err != nil {
		log.Fatalf("[edge] %v", err)
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	log.Printf("[edge] starting %s", strings.Join(names, ", "))
	var wg sync.WaitGroup
	for _, n := range names {
		wg.Add(1)
		go func(name string) {
			defer wg.Done()
			supervise(ctx, name, filepath.Join(binDir, name), WithDefaults(ChildEnv(os.Environ(), name), name, hostname()))
		}(n)
	}
	wg.Wait()
	log.Printf("[edge] stopped")
}

// services: the requested list (validated against what's installed) or everything installed.
func services(binDir, want string) ([]string, error) {
	entries, err := os.ReadDir(binDir)
	if err != nil {
		return nil, err
	}
	have := map[string]bool{}
	for _, e := range entries {
		if !e.IsDir() && e.Name() != "zc8-edge" {
			have[e.Name()] = true
		}
	}
	var out []string
	if strings.TrimSpace(want) == "" {
		for n := range have {
			out = append(out, n)
		}
	} else {
		for _, n := range strings.Split(want, ",") {
			n = strings.TrimSpace(n)
			if n == "" {
				continue
			}
			if !have[n] {
				return nil, fmt.Errorf("unknown service %q (installed: %s)", n, strings.Join(keys(have), ", "))
			}
			out = append(out, n)
		}
	}
	sort.Strings(out)
	if len(out) == 0 {
		return nil, fmt.Errorf("no services to run")
	}
	return out, nil
}

// ChildEnv: the shared environment with NAME__KEY overrides applied as KEY for this service (and
// every NAME__ variable removed, so services never see each other's settings).
func ChildEnv(env []string, name string) []string {
	prefix := strings.ToUpper(strings.ReplaceAll(name, "-", "_")) + "__"
	base := map[string]string{}
	var order []string
	set := func(k, v string) {
		if _, ok := base[k]; !ok {
			order = append(order, k)
		}
		base[k] = v
	}
	var overrides [][2]string
	for _, kv := range env {
		k, v, ok := strings.Cut(kv, "=")
		if !ok {
			continue
		}
		if strings.HasPrefix(k, prefix) {
			overrides = append(overrides, [2]string{strings.TrimPrefix(k, prefix), v})
			continue
		}
		if strings.Contains(k, "__") {
			continue // another service's override
		}
		set(k, v)
	}
	for _, o := range overrides {
		set(o[0], o[1])
	}
	out := make([]string, 0, len(order))
	for _, k := range order {
		out = append(out, k+"="+base[k])
	}
	return out
}

// Replica names the services require (they name their NATS connections/consumers after them):
// this host's name unless set -- one container is one replica.
var instanceVars = map[string]string{
	"parser":         "PARSER_INSTANCE",
	"dispatcher":     "DISPATCHER_INSTANCE",
	"data-influxdb3": "OUTPUT_INSTANCE",
	"push":           "OUTPUT_INSTANCE",
	"http-adapter":   "ADAPTER_INSTANCE",
	"upload":         "ADAPTER_INSTANCE",
	"lns":            "LNS_INSTANCE",
}

// metricsPorts: each service's /metrics port inside the one container (DECISIONS.md D52); all
// would default to :9464 otherwise. NAME__METRICS_ADDR overrides.
var metricsPorts = map[string]string{
	"parser":         ":9464",
	"data-influxdb3": ":9465",
	"push":           ":9466",
	"dispatcher":     ":9467",
	"http-adapter":   ":9468",
	"upload":         ":9469",
	"lns":            ":9470",
	"nats-auth":      ":9471",
}

// WithDefaults: the service's instance variable and metrics port, when they aren't set already.
func WithDefaults(env []string, name, host string) []string {
	if p, ok := metricsPorts[name]; ok && !hasVar(env, "METRICS_ADDR") {
		env = append(env, "METRICS_ADDR="+p)
	}
	k, ok := instanceVars[name]
	if !ok {
		return env
	}
	for _, kv := range env {
		if strings.HasPrefix(kv, k+"=") && len(kv) > len(k)+1 {
			return env
		}
	}
	v := host
	if name == "http-adapter" || name == "upload" {
		v = strings.TrimSuffix(name, "-adapter") + "-" + host
	}
	return append(env, k+"="+v)
}

func hasVar(env []string, k string) bool {
	for _, kv := range env {
		if strings.HasPrefix(kv, k+"=") && len(kv) > len(k)+1 {
			return true
		}
	}
	return false
}

func hostname() string {
	h, err := os.Hostname()
	if err != nil || h == "" {
		return "edge"
	}
	return h
}

func supervise(ctx context.Context, name, path string, env []string) {
	backoff := time.Second
	for ctx.Err() == nil {
		started := time.Now()
		err := run(ctx, name, path, env)
		if ctx.Err() != nil {
			return
		}
		if time.Since(started) > time.Minute {
			backoff = time.Second
		}
		log.Printf("[edge] %s exited (%v), restarting in %s", name, err, backoff)
		select {
		case <-ctx.Done():
			return
		case <-time.After(backoff):
		}
		if backoff < 30*time.Second {
			backoff *= 2
		}
	}
}

func run(ctx context.Context, name, path string, env []string) error {
	cmd := exec.Command(path)
	cmd.Env = env
	stdout, _ := cmd.StdoutPipe()
	stderr, _ := cmd.StderrPipe()
	if err := cmd.Start(); err != nil {
		return err
	}
	var pipes sync.WaitGroup
	pipes.Add(2)
	go prefix(&pipes, name, stdout)
	go prefix(&pipes, name, stderr)
	done := make(chan error, 1)
	go func() {
		pipes.Wait()
		done <- cmd.Wait()
	}()
	select {
	case err := <-done:
		return err
	case <-ctx.Done():
		_ = cmd.Process.Signal(syscall.SIGTERM)
		select {
		case err := <-done:
			return err
		case <-time.After(25 * time.Second):
			_ = cmd.Process.Kill()
			return <-done
		}
	}
}

// One log stream, each line tagged with its service.
func prefix(wg *sync.WaitGroup, name string, r io.Reader) {
	defer wg.Done()
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 64*1024), 1024*1024)
	for sc.Scan() {
		fmt.Fprintf(os.Stdout, "%-14s %s\n", name, sc.Text())
	}
}

func keys(m map[string]bool) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

func envOr(k, d string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return d
}
