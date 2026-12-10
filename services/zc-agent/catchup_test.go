package main

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/nats-io/nkeys"
)

func quietLog() *slog.Logger { return slog.New(slog.NewTextHandler(io.Discard, nil)) }

func TestCatchupGapDetection(t *testing.T) {
	c := newCatchup(quietLog(), t.TempDir(), "", "", nil)
	t0 := time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)
	c.next("s1", 1, t0, true) // a new relay: no gap before its first record
	c.next("s1", 2, t0.Add(time.Second), true)
	if len(c.st.Gaps) != 0 {
		t.Fatalf("gaps %v", c.st.Gaps)
	}
	c.next("s1", 50, t0.Add(8*24*time.Hour), true) // 3..49 dropped by the site's stream
	if len(c.st.Gaps) != 1 {
		t.Fatalf("gaps %v", c.st.Gaps)
	}
	g := c.st.Gaps[0]
	if !g.From.Equal(t0.Add(time.Second).Add(-catchupMargin).Truncate(time.Minute)) || !g.To.Equal(t0.Add(8*24*time.Hour).Add(catchupMargin)) {
		t.Fatalf("gap %+v", g)
	}
	c.next("s1", 52, t0.Add(9*24*time.Hour), false) // a partial relay (peer): seq jumps are its filters, not losses
	c.next("s2", 900, t0.Add(10*24*time.Hour), true) // a recreated stream counts afresh
	if len(c.st.Gaps) != 1 {
		t.Fatalf("gaps %v", c.st.Gaps)
	}
	// survives a restart
	c.save()
	d := newCatchup(quietLog(), strings.TrimSuffix(c.path, "/catchup.json"), "", "", nil)
	if len(d.st.Gaps) != 1 || d.st.LastSeq != 900 || d.st.Stream != "s2" {
		t.Fatalf("reloaded %+v", d.st)
	}
}

// The gap is exported from the site's InfluxDB an hour at a time (a refused hour halved) and each piece uploaded
// with the site's signature over "backfill:{ts}:{from}:{to}:{sha256}" -- what apps/api's PUT /api/sites/backfill checks.
func TestCatchupExportsAndUploads(t *testing.T) {
	kp, _ := nkeys.CreateUser()
	pub, _ := kp.PublicKey()
	sign := func(s string) string { sig, _ := kp.Sign([]byte(s)); return base64.RawURLEncoding.EncodeToString(sig) }

	var queries []string
	influx := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct{ Db, Q, Format string }
		_ = json.NewDecoder(r.Body).Decode(&body)
		if body.Format != "parquet" || body.Db != "iot" {
			w.WriteHeader(400)
			return
		}
		queries = append(queries, body.Q)
		if strings.Contains(body.Q, "T11:00:00Z' AND time < TIMESTAMP '2026-12-01T12:00:00Z'") {
			w.WriteHeader(500) // Core's file limit: the hour is halved
			_, _ = w.Write([]byte(`{"error":"Query would scan 500 Parquet files, exceeding the file limit"}`))
			return
		}
		_, _ = w.Write([]byte("PAR1 fake parquet for " + body.Q))
	}))
	defer influx.Close()

	type upload struct{ from, to string }
	var uploads []upload
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		data, _ := io.ReadAll(r.Body)
		sum := sha256.Sum256(data)
		q := r.URL.Query()
		msg := "backfill:" + r.Header.Get("X-Zc8-Ts") + ":" + q.Get("from") + ":" + q.Get("to") + ":" + hex.EncodeToString(sum[:])
		sig, _ := base64.RawURLEncoding.DecodeString(r.Header.Get("X-Zc8-Sig"))
		vk, _ := nkeys.FromPublicKey(r.Header.Get("X-Zc8-Site-Key"))
		if r.Method != http.MethodPut || r.URL.Path != "/api/sites/backfill" || vk == nil || vk.Verify([]byte(msg), sig) != nil {
			w.WriteHeader(403)
			return
		}
		uploads = append(uploads, upload{q.Get("from"), q.Get("to")})
		_, _ = w.Write([]byte(`{"id":"x","duplicate":false}`))
	}))
	defer api.Close()

	t.Setenv("SITE_INFLUX_URL", influx.URL)
	c := newCatchup(quietLog(), t.TempDir(), api.URL, pub, sign)
	t0 := time.Date(2026, 12, 1, 10, 30, 0, 0, time.UTC)
	c.st.Gaps = []gap{{From: t0, To: t0.Add(2 * time.Hour)}} // 10:30 .. 12:30
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	for len(c.st.Gaps) > 0 && ctx.Err() == nil { // what run() does each tick, without waiting for it
		g := c.st.Gaps[0]
		end := g.From.Truncate(time.Hour).Add(time.Hour)
		if end.After(g.To) {
			end = g.To
		}
		if err := c.piece(ctx, g.From, end); err != nil {
			t.Fatal(err)
		}
		if end.Before(g.To) {
			c.st.Gaps[0].From = end
		} else {
			c.st.Gaps = c.st.Gaps[1:]
		}
	}
	want := []upload{
		{"2026-12-01T10:30:00Z", "2026-12-01T11:00:00Z"},
		{"2026-12-01T11:00:00Z", "2026-12-01T11:30:00Z"}, // the refused hour, halved
		{"2026-12-01T11:30:00Z", "2026-12-01T12:00:00Z"},
		{"2026-12-01T12:00:00Z", "2026-12-01T12:30:00Z"},
	}
	if len(uploads) != len(want) {
		t.Fatalf("uploads %v", uploads)
	}
	for i := range want {
		if uploads[i] != want[i] {
			t.Fatalf("upload %d = %v, want %v", i, uploads[i], want[i])
		}
	}
	if c.sent != 4 {
		t.Fatalf("sent %d", c.sent)
	}
}
