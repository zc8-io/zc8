package main

// Watching video devices (D71). The sync answer lists, per camera/recorder this gateway carries, how to
// reach it; the agent -- on the cameras' network -- checks each one every minute (does it answer RTSP?)
// and keeps its event stream open (profile "dahua": /cgi-bin/eventManager.cgi attach, HTTP digest).
// What it sees goes to POST {api}/api/tv/agent/readings, batched; apps/api publishes it to
// ingest.{org}.{device} for the parser. Event bodies are forwarded exactly as the device sent them: the
// decoder (packages/go-parse/devices/intelbras) owns their format.

import (
	"bufio"
	"bytes"
	"context"
	"crypto/md5"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"mime"
	"mime/multipart"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

type WatchEntry struct {
	Device   string `json:"device"`
	Org      string `json:"org"`
	Profile  string `json:"profile"`
	Host     string `json:"host"`
	RTSPPort int    `json:"rtspPort"`
	HTTPPort int    `json:"httpPort"`
	Username string `json:"username"`
	Password string `json:"password"`
	Events   bool   `json:"events"`
	Channels []struct {
		Device  string `json:"device"`
		Channel int    `json:"channel"`
	} `json:"channels"`
}

func (w WatchEntry) key() string { b, _ := json.Marshal(w); return string(b) }

type reading struct {
	Device string         `json:"device"`
	At     string         `json:"at"`
	Data   map[string]any `json:"data"`
}

// watcher runs one goroutine pair per watched device and restarts them when the entry changes.
type watcher struct {
	log     *slog.Logger
	out     chan reading
	mu      sync.Mutex
	running map[string]context.CancelFunc // entry key -> stop
	every   time.Duration
}

func newWatcher(log *slog.Logger) *watcher {
	return &watcher{log: log, out: make(chan reading, 4096), running: map[string]context.CancelFunc{}, every: time.Minute}
}

func (w *watcher) set(ctx context.Context, entries []WatchEntry) {
	w.mu.Lock()
	defer w.mu.Unlock()
	want := map[string]WatchEntry{}
	for _, e := range entries {
		want[e.key()] = e
	}
	for k, stop := range w.running {
		if _, ok := want[k]; !ok {
			stop()
			delete(w.running, k)
		}
	}
	for k, e := range want {
		if _, ok := w.running[k]; ok {
			continue
		}
		cctx, stop := context.WithCancel(ctx)
		w.running[k] = stop
		go w.check(cctx, e)
		if e.Events && e.Profile == "dahua" {
			go w.events(cctx, e)
		}
	}
}

func (w *watcher) emit(device string, data map[string]any) {
	select {
	case w.out <- reading{Device: device, At: time.Now().UTC().Format(time.RFC3339Nano), Data: data}:
	default: // apps/api unreachable for long: drop rather than grow without bound
	}
}

// check: every minute, does the device answer RTSP? One reading per channel device (and the recorder).
func (w *watcher) check(ctx context.Context, e WatchEntry) {
	t := time.NewTicker(w.every)
	defer t.Stop()
	for {
		ok := rtspAlive(ctx, e.Host, e.RTSPPort)
		devs := map[string]bool{e.Device: true}
		for _, ch := range e.Channels {
			devs[ch.Device] = true
		}
		for d := range devs {
			w.emit(d, map[string]any{"kind": "check", "reachable": ok})
		}
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

// rtspAlive: an RTSP OPTIONS answered with any RTSP status (401 included) = the device is up.
func rtspAlive(ctx context.Context, host string, port int) bool {
	d := net.Dialer{Timeout: 5 * time.Second}
	c, err := d.DialContext(ctx, "tcp", net.JoinHostPort(host, strconv.Itoa(port)))
	if err != nil {
		return false
	}
	defer c.Close()
	_ = c.SetDeadline(time.Now().Add(5 * time.Second))
	if _, err := fmt.Fprintf(c, "OPTIONS rtsp://%s/ RTSP/1.0\r\nCSeq: 1\r\nUser-Agent: zc8-zctv-agent\r\n\r\n", net.JoinHostPort(host, strconv.Itoa(port))); err != nil {
		return false
	}
	line, err := bufio.NewReader(c).ReadString('\n')
	return err == nil && strings.HasPrefix(line, "RTSP/1.")
}

// events: keep the device's event stream open; forward each body that isn't a heartbeat.
func (w *watcher) events(ctx context.Context, e WatchEntry) {
	u := fmt.Sprintf("http://%s/cgi-bin/eventManager.cgi?action=attach&codes=%%5BAll%%5D&heartbeat=20", net.JoinHostPort(e.Host, strconv.Itoa(e.HTTPPort)))
	backoff := 5 * time.Second
	for ctx.Err() == nil {
		err := w.stream(ctx, u, e)
		if ctx.Err() != nil {
			return
		}
		w.log.Warn("video events: stream ended, reconnecting", "device", e.Device, "err", err, "in", backoff)
		select {
		case <-ctx.Done():
			return
		case <-time.After(backoff):
		}
		backoff = min(backoff*2, 5*time.Minute)
	}
}

func (w *watcher) stream(ctx context.Context, u string, e WatchEntry) error {
	client := &http.Client{} // no timeout: a long-lived stream; heartbeats every 20 s, idle check below
	res, err := digestDo(ctx, client, u, e.Username, e.Password)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return fmt.Errorf("HTTP %d", res.StatusCode)
	}
	_, params, err := mime.ParseMediaType(res.Header.Get("Content-Type"))
	if err != nil || params["boundary"] == "" {
		return fmt.Errorf("not a multipart stream: %q", res.Header.Get("Content-Type"))
	}
	// A stream silent for 2 minutes (3 heartbeats missed) is dead: close it so we reconnect.
	idle := time.AfterFunc(2*time.Minute, func() { res.Body.Close() })
	defer idle.Stop()
	mr := multipart.NewReader(res.Body, params["boundary"])
	for {
		p, err := mr.NextPart()
		if err != nil {
			return err
		}
		idle.Reset(2 * time.Minute)
		body, _ := io.ReadAll(io.LimitReader(p, 64<<10))
		text := strings.TrimSpace(string(body))
		if text == "" || text == "Heartbeat" {
			continue
		}
		w.emit(e.Device, map[string]any{"kind": "event", "text": text})
	}
}

// post: batches readings every 2 s (or 500 at once): over NATS (viaNats, D74) when connected, else to
// apps/api's HTTPS endpoint.
func (w *watcher) post(ctx context.Context, api, token string, viaNats func([]reading) error) {
	client := &http.Client{Timeout: 15 * time.Second}
	var batch []reading
	t := time.NewTicker(2 * time.Second)
	defer t.Stop()
	send := func() {
		if len(batch) == 0 {
			return
		}
		if viaNats != nil && viaNats(batch) == nil {
			batch = batch[:0]
			return
		}
		body, _ := json.Marshal(map[string]any{"items": batch})
		req, _ := http.NewRequestWithContext(ctx, "POST", api+"/api/tv/agent/readings", bytes.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set("Content-Type", "application/json")
		res, err := client.Do(req)
		if err != nil {
			w.log.Warn("video readings: post failed (keeping them)", "err", err, "n", len(batch))
			if len(batch) > 2000 {
				batch = batch[len(batch)-2000:]
			}
			return
		}
		io.Copy(io.Discard, res.Body)
		res.Body.Close()
		if res.StatusCode >= 500 {
			w.log.Warn("video readings: apps/api error (keeping them)", "status", res.StatusCode, "n", len(batch))
			return
		}
		batch = batch[:0]
	}
	for {
		select {
		case <-ctx.Done():
			return
		case r := <-w.out:
			batch = append(batch, r)
			if len(batch) >= 500 {
				send()
			}
		case <-t.C:
			send()
		}
	}
}

// ---- HTTP digest (RFC 7616, MD5, qop=auth), the device API's login
var challengeRe = regexp.MustCompile(`(\w+)=(?:"([^"]*)"|([^,\s]*))`)

func digestDo(ctx context.Context, client *http.Client, rawURL, user, pass string) (*http.Response, error) {
	req, _ := http.NewRequestWithContext(ctx, "GET", rawURL, nil)
	res, err := client.Do(req)
	if err != nil || res.StatusCode != http.StatusUnauthorized {
		return res, err
	}
	www := res.Header.Get("WWW-Authenticate")
	io.Copy(io.Discard, res.Body)
	res.Body.Close()
	req, _ = http.NewRequestWithContext(ctx, "GET", rawURL, nil)
	if strings.HasPrefix(strings.ToLower(www), "basic") {
		req.SetBasicAuth(user, pass)
	} else {
		u, _ := url.Parse(rawURL)
		req.Header.Set("Authorization", digestAuth(www, "GET", u.RequestURI(), user, pass, newCnonce()))
	}
	return client.Do(req)
}

func newCnonce() string {
	b := make([]byte, 8)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func digestAuth(www, method, uri, user, pass, cnonce string) string {
	ch := map[string]string{}
	for _, m := range challengeRe.FindAllStringSubmatch(strings.TrimSpace(strings.TrimPrefix(www, "Digest")), -1) {
		v := m[2]
		if v == "" {
			v = m[3]
		}
		ch[strings.ToLower(m[1])] = v
	}
	h := func(s string) string { s2 := md5.Sum([]byte(s)); return hex.EncodeToString(s2[:]) }
	ha1, ha2, nc := h(user+":"+ch["realm"]+":"+pass), h(method+":"+uri), "00000001"
	qop := ""
	for _, q := range strings.Split(ch["qop"], ",") {
		if strings.TrimSpace(q) == "auth" {
			qop = "auth"
		}
	}
	var resp string
	if qop != "" {
		resp = h(ha1 + ":" + ch["nonce"] + ":" + nc + ":" + cnonce + ":" + qop + ":" + ha2)
	} else {
		resp = h(ha1 + ":" + ch["nonce"] + ":" + ha2)
	}
	parts := []string{`username="` + user + `"`, `realm="` + ch["realm"] + `"`, `nonce="` + ch["nonce"] + `"`, `uri="` + uri + `"`, `response="` + resp + `"`, "algorithm=MD5"}
	if qop != "" {
		parts = append(parts, "qop="+qop, "nc="+nc, `cnonce="`+cnonce+`"`)
	}
	if ch["opaque"] != "" {
		parts = append(parts, `opaque="`+ch["opaque"]+`"`)
	}
	return "Digest " + strings.Join(parts, ", ")
}
