package main

// Catch-up files (D96). Streaming (relay.go) is the normal path. When the site's DATA stream dropped records the relay
// never sent -- the link was down longer than DATA keeps them -- the relay records the gap (the time of the last
// record it sent .. the time of the oldest one still in DATA). This worker exports that range from the site's
// InfluxDB as Parquet, an hour at a time (InfluxDB 3 Core refuses queries over too many files; a refused hour is
// halved), and uploads each piece to the SaaS (PUT /api/sites/backfill, signed with the site's key). The SaaS's
// lake imports it under the site's org and skips readings it already has, so margins and repeats are harmless.
// Gaps survive restarts (STATE_DIR/catchup.json). Only for a relay that sends everything ("data.>"): a peer that
// shares part of its data would export what it doesn't share.
//
// Env: SITE_INFLUX_URL (http://influxdb:8181), SITE_INFLUX_DBS (comma list, "iot"), SITE_INFLUX_TOKEN (empty).

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

const catchupMargin = 5 * time.Minute // readings are stamped by the device: a little either side of the gap

type gap struct {
	From time.Time `json:"from"` // next hour to send
	To   time.Time `json:"to"`
}

type catchupState struct {
	LastSeq  uint64    `json:"lastSeq"`  // the last record the relay sent (site stream sequence)
	LastTime time.Time `json:"lastTime"` // and when the site's stream stored it
	Stream   string    `json:"stream"`   // the site stream it counts in (recreated = sequences restart)
	Gaps     []gap     `json:"gaps"`
}

type catchup struct {
	log    *slog.Logger
	path   string
	api    string
	pub    string
	sign   func(string) string
	influx string
	dbs    []string
	token  string
	http   *http.Client

	mu    sync.Mutex
	st    catchupState
	dirty bool
	sent  int // files uploaded since start
	err   string
}

func newCatchup(log *slog.Logger, stateDir, api, pub string, sign func(string) string) *catchup {
	c := &catchup{
		log: log, path: filepath.Join(stateDir, "catchup.json"), api: api, pub: pub, sign: sign,
		influx: strings.TrimRight(env("SITE_INFLUX_URL", "http://influxdb:8181"), "/"),
		token:  env("SITE_INFLUX_TOKEN", ""),
		http:   &http.Client{Timeout: 5 * time.Minute},
	}
	for _, d := range strings.Split(env("SITE_INFLUX_DBS", "iot"), ",") {
		if d = strings.TrimSpace(d); d != "" {
			c.dbs = append(c.dbs, d)
		}
	}
	if raw, err := os.ReadFile(c.path); err == nil {
		_ = json.Unmarshal(raw, &c.st)
	}
	return c
}

// next: the relay is about to send record seq of the site's stream (stored at t). With the relay sending everything
// (full: "data.>" -- every record of DATA), records are delivered strictly in order, so a jump past the last one
// sent means the stream dropped the ones between: a gap from the last sent record's time to this one's. Nothing
// sent yet (a new relay) or a recreated stream starts counting afresh.
func (c *catchup) next(stream string, seq uint64, t time.Time, full bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if stream != c.st.Stream {
		c.st.Stream, c.st.LastSeq, c.dirty = stream, 0, true
	}
	if full && c.st.LastSeq > 0 && seq > c.st.LastSeq+1 && t.After(c.st.LastTime) {
		g := gap{From: c.st.LastTime.Add(-catchupMargin).Truncate(time.Minute), To: t.Add(catchupMargin)}
		c.log.Warn("relay: the site's stream dropped records before they were sent; catching up with files", "from", g.From, "to", g.To, "lost", seq-c.st.LastSeq-1)
		c.st.Gaps = append(c.st.Gaps, g)
	}
	if seq > c.st.LastSeq {
		c.st.LastSeq, c.st.LastTime, c.dirty = seq, t, true
	}
}

func (c *catchup) save() {
	c.mu.Lock()
	if !c.dirty {
		c.mu.Unlock()
		return
	}
	raw, _ := json.Marshal(c.st)
	c.dirty = false
	c.mu.Unlock()
	tmp := c.path + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o600); err == nil {
		_ = os.Rename(tmp, c.path)
	}
}

func (c *catchup) status() map[string]any {
	c.mu.Lock()
	defer c.mu.Unlock()
	out := map[string]any{"gaps": len(c.st.Gaps), "filesSent": c.sent}
	if len(c.st.Gaps) > 0 {
		out["from"] = c.st.Gaps[0].From
	}
	if c.err != "" {
		out["error"] = c.err
	}
	return out
}

// run: saves the state every 10 s and works the gaps off, oldest first.
func (c *catchup) run(ctx context.Context) {
	tick := time.NewTicker(10 * time.Second)
	defer tick.Stop()
	defer c.save()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
		c.save()
		c.mu.Lock()
		var g *gap
		if len(c.st.Gaps) > 0 {
			x := c.st.Gaps[0]
			g = &x
		}
		c.mu.Unlock()
		if g == nil {
			continue
		}
		end := g.From.Truncate(time.Hour).Add(time.Hour)
		if end.After(g.To) {
			end = g.To
		}
		if err := c.piece(ctx, g.From, end); err != nil {
			c.mu.Lock()
			c.err = err.Error()
			c.mu.Unlock()
			c.log.Warn("catch-up: will retry", "from", g.From, "to", end, "err", err)
			select {
			case <-ctx.Done():
				return
			case <-time.After(time.Minute):
			}
			continue
		}
		c.mu.Lock()
		c.err = ""
		if len(c.st.Gaps) > 0 {
			if end.Before(c.st.Gaps[0].To) {
				c.st.Gaps[0].From = end
			} else {
				c.st.Gaps = c.st.Gaps[1:]
				c.log.Info("catch-up: gap sent", "to", end)
			}
		}
		c.dirty = true
		c.mu.Unlock()
	}
}

// piece: [from, to) from every configured database, each as its own file.
func (c *catchup) piece(ctx context.Context, from, to time.Time) error {
	for _, db := range c.dbs {
		if err := c.window(ctx, db, from, to); err != nil {
			return fmt.Errorf("%s: %w", db, err)
		}
	}
	return nil
}

func (c *catchup) window(ctx context.Context, db string, from, to time.Time) error {
	data, err := c.export(ctx, db, from, to)
	if err != nil && strings.Contains(err.Error(), "Parquet files") && to.Sub(from) > 5*time.Minute {
		mid := from.Add(to.Sub(from) / 2).Truncate(time.Second)
		if err := c.window(ctx, db, from, mid); err != nil {
			return err
		}
		return c.window(ctx, db, mid, to)
	}
	if err != nil {
		return err
	}
	if data == nil {
		return nil // nothing stored in that window
	}
	return c.upload(ctx, from, to, data)
}

// export: InfluxDB 3's query API answers Parquet (a supported export, not Core's own files). Empty = no rows.
func (c *catchup) export(ctx context.Context, db string, from, to time.Time) ([]byte, error) {
	q := fmt.Sprintf("SELECT * FROM sensor_data WHERE time >= TIMESTAMP '%s' AND time < TIMESTAMP '%s'", from.UTC().Format(time.RFC3339Nano), to.UTC().Format(time.RFC3339Nano))
	body, _ := json.Marshal(map[string]string{"db": db, "q": q, "format": "parquet"})
	req, _ := http.NewRequestWithContext(ctx, http.MethodPost, c.influx+"/api/v3/query_sql", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	if c.token != "" {
		req.Header.Set("Authorization", "Bearer "+c.token)
	}
	res, err := c.http.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	data, err := io.ReadAll(io.LimitReader(res.Body, 65<<20))
	if err != nil {
		return nil, err
	}
	if res.StatusCode == http.StatusNotFound && bytes.Contains(data, []byte("not found")) {
		return nil, nil // no such table/database yet: nothing to send
	}
	if res.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("influxdb %d: %s", res.StatusCode, strings.TrimSpace(string(data[:min(len(data), 300)])))
	}
	if len(data) > 64<<20 {
		return nil, fmt.Errorf("Parquet files: the window is over 64 MiB") // halved like a refused window
	}
	if len(data) < 4 || string(data[:4]) != "PAR1" {
		return nil, nil
	}
	return data, nil
}

func (c *catchup) upload(ctx context.Context, from, to time.Time, data []byte) error {
	sum := sha256.Sum256(data)
	sha := hex.EncodeToString(sum[:])
	f, t := from.UTC().Format(time.RFC3339), to.UTC().Format(time.RFC3339)
	ts := strconv.FormatInt(time.Now().Unix(), 10)
	req, _ := http.NewRequestWithContext(ctx, http.MethodPut, c.api+"/api/sites/backfill?from="+url.QueryEscape(f)+"&to="+url.QueryEscape(t), bytes.NewReader(data))
	req.Header.Set("Content-Type", "application/vnd.apache.parquet")
	req.Header.Set("X-Zc8-Site-Key", c.pub)
	req.Header.Set("X-Zc8-Ts", ts)
	req.Header.Set("X-Zc8-Sig", c.sign("backfill:"+ts+":"+f+":"+t+":"+sha))
	res, err := c.http.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	msg, _ := io.ReadAll(io.LimitReader(res.Body, 4096))
	if res.StatusCode != http.StatusOK {
		return fmt.Errorf("upload %d: %s", res.StatusCode, strings.TrimSpace(string(msg)))
	}
	c.mu.Lock()
	c.sent++
	c.mu.Unlock()
	c.log.Info("catch-up: file sent", "from", f, "to", t, "bytes", len(data))
	return nil
}
