package main

// /metrics on HEALTH_LISTEN (D52 label rules): this gateway's totals for Prometheus. MediaMTX's own
// metrics listen on localhost only and label every sample with a path (= a camera id) or a session /
// connection id; Prometheus must never get those (cardinality, and no tenancy). So the agent reads them
// over loopback and sums each metric over everything but a few bounded labels (state, type), keeping the
// mediamtx_ name: e.g. mediamtx_paths{state="ready"} = how many cameras are live on this gateway,
// mediamtx_webrtc_sessions_bytes_sent = all WebRTC viewers' traffic. Plus the agent's own:
// zc8_build_info, zc8_zctv_agent_config_loaded, zc8_media_mediamtx_up.

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"
)

// keptLabels: bounded values only.
var keptLabels = map[string]bool{"state": true, "type": true}

// aggregate reads Prometheus text and returns one line per (metric, kept labels), summed.
func aggregate(r io.Reader) []string {
	sums := map[string]float64{}
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 64<<10), 1<<20)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" || line[0] == '#' {
			continue
		}
		name, labels, rest := line, "", ""
		if i := strings.IndexByte(line, '{'); i >= 0 {
			j := strings.LastIndexByte(line, '}')
			if j < i {
				continue
			}
			name, labels, rest = line[:i], line[i+1:j], strings.TrimSpace(line[j+1:])
		} else if i := strings.IndexByte(line, ' '); i >= 0 {
			name, rest = line[:i], strings.TrimSpace(line[i+1:])
		} else {
			continue
		}
		if f := strings.Fields(rest); len(f) > 0 {
			rest = f[0] // drop an optional timestamp
		}
		v, err := strconv.ParseFloat(rest, 64)
		if err != nil {
			continue
		}
		if !strings.HasPrefix(name, "mediamtx_") {
			name = "mediamtx_" + name
		}
		var keep []string
		for _, kv := range splitLabels(labels) {
			if k, _, ok := strings.Cut(kv, "="); ok && keptLabels[k] {
				keep = append(keep, kv)
			}
		}
		sort.Strings(keep)
		key := name
		if len(keep) > 0 {
			key += "{" + strings.Join(keep, ",") + "}"
		}
		sums[key] += v
	}
	out := make([]string, 0, len(sums))
	for k, v := range sums {
		out = append(out, k+" "+strconv.FormatFloat(v, 'f', -1, 64))
	}
	sort.Strings(out)
	return out
}

// splitLabels splits `a="x",b="y,z"` at commas outside quotes.
func splitLabels(s string) []string {
	var out []string
	inQ, esc, start := false, false, 0
	for i := 0; i < len(s); i++ {
		switch c := s[i]; {
		case esc:
			esc = false
		case c == '\\':
			esc = true
		case c == '"':
			inQ = !inQ
		case c == ',' && !inQ:
			out = append(out, strings.TrimSpace(s[start:i]))
			start = i + 1
		}
	}
	if t := strings.TrimSpace(s[start:]); t != "" {
		out = append(out, t)
	}
	return out
}

// metricsHandler serves the totals; mediamtxMetrics = MediaMTX's metrics URL on localhost ("" = off).
func metricsHandler(mediamtxMetrics string, st *state) http.HandlerFunc {
	client := &http.Client{Timeout: 5 * time.Second}
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain; version=0.0.4")
		fmt.Fprintf(w, "zc8_build_info{service=\"zctv-agent\",version=%q} 1\n", version)
		loaded := 0
		if st.signingKey() != nil {
			loaded = 1
		}
		fmt.Fprintf(w, "zc8_zctv_agent_config_loaded %d\n", loaded)
		up := 0
		var lines []string
		if mediamtxMetrics != "" {
			ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
			defer cancel()
			req, _ := http.NewRequestWithContext(ctx, "GET", mediamtxMetrics, nil)
			if res, err := client.Do(req); err == nil {
				if res.StatusCode == http.StatusOK {
					up = 1
					lines = aggregate(io.LimitReader(res.Body, 8<<20))
				}
				res.Body.Close()
			}
		}
		fmt.Fprintf(w, "zc8_media_mediamtx_up %d\n", up)
		for _, l := range lines {
			fmt.Fprintln(w, l)
		}
	}
}
