package main

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// Vectors from apps/api (src/media/gateways.ts): key = 32 bytes of 7, now = 1_800_000_000 s, ttl 1 h.
var key = bytes.Repeat([]byte{7}, 32)

const (
	camPath = "cam/01a1e7611a7579818997423528b5e4af"
	play    = "1800003600.W0fRyk-3pm7eu9_wq2lBoedoX04tfnwyxU5zF7GeL3o"
	publish = "1800003600.efRMsgl5cX893d1WnlBY17JtrjEa0K7grFzwY-rRaBY"
)

var now = time.Unix(1_800_000_000, 0)

func TestTokensMatchTheAPI(t *testing.T) {
	if !verifyToken(key, play, camPath, "", now) {
		t.Fatal("play token from apps/api rejected")
	}
	if !verifyToken(key, publish, "pub/test", "publish:", now) {
		t.Fatal("publish token from apps/api rejected")
	}
	if verifyToken(key, play, camPath, "", now.Add(2*time.Hour)) {
		t.Fatal("expired token accepted")
	}
	if verifyToken(bytes.Repeat([]byte{8}, 32), play, camPath, "", now) {
		t.Fatal("other key accepted")
	}
	if verifyToken(key, publish, "pub/test", "", now) {
		t.Fatal("publish token accepted for reading")
	}
}

func TestDecide(t *testing.T) {
	cases := []struct {
		r    authReq
		want bool
	}{
		{authReq{Action: "read", Path: camPath, Query: "token=" + play}, true},
		{authReq{Action: "read", Path: camPath, Token: play}, true},
		{authReq{Action: "read", Path: camPath, Password: play}, true},
		{authReq{Action: "read", Path: camPath}, false},
		{authReq{Action: "read", Path: "cam/ffffffffffffffffffffffffffffffff", Token: play}, false},
		{authReq{Action: "read", Path: "other/x", Token: play}, false},
		{authReq{Action: "publish", Path: camPath, Token: play}, false},
		{authReq{Action: "publish", Path: "pub/test", Token: publish}, true},
		{authReq{Action: "publish", Path: "pub/test", Token: play}, false},
		{authReq{Action: "read", Path: "pub/test", IP: "127.0.0.1"}, true},
		{authReq{Action: "read", Path: "pub/test", IP: "172.18.0.1"}, false},
		{authReq{Action: "read", Path: camPath, IP: "127.0.0.1"}, false},
		{authReq{Action: "api", IP: "127.0.0.1"}, true},
		{authReq{Action: "api", IP: "10.0.0.9"}, false},
		{authReq{Action: "pprof", IP: "127.0.0.1"}, false},
	}
	for i, c := range cases {
		if got := decide(c.r, key, now); got != c.want {
			t.Errorf("case %d %+v: got %v want %v", i, c.r, got, c.want)
		}
	}
	if decide(authReq{Action: "read", Path: camPath, Token: play}, nil, now) {
		t.Fatal("no key yet must deny")
	}
}

// A stand-in for MediaMTX's control API: in-memory paths.
func TestReconcile(t *testing.T) {
	var mu sync.Mutex
	paths := map[string]Path{
		"cam/gone":  {Name: "cam/gone", Source: "rtsp://gone"},
		"cam/stale": {Name: "cam/stale", Source: "rtsp://old", SourceOnDemand: true, RTSPTransport: "tcp"},
		"pub/test":  {Name: "pub/test", Source: "publisher"},
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		switch {
		case r.Method == "GET" && strings.HasPrefix(r.URL.Path, "/v3/config/paths/list"):
			items := []Path{}
			for _, p := range paths {
				items = append(items, p)
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"pageCount": 1, "items": items})
		case r.Method == "POST" && strings.HasPrefix(r.URL.Path, "/v3/config/paths/add/"),
			r.Method == "PATCH" && strings.HasPrefix(r.URL.Path, "/v3/config/paths/patch/"):
			name := r.URL.Path[strings.Index(r.URL.Path, "/cam/")+1:]
			var p Path
			_ = json.NewDecoder(r.Body).Decode(&p)
			p.Name = name
			paths[name] = p
		case r.Method == "DELETE":
			delete(paths, r.URL.Path[strings.Index(r.URL.Path, "/cam/")+1:])
		default:
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()
	m := mtx{base: srv.URL, client: srv.Client()}
	want := []Path{
		{Name: "cam/new", Source: "rtsp://new", SourceOnDemand: true, RTSPTransport: "tcp"},
		{Name: "cam/stale", Source: "rtsp://fresh", SourceOnDemand: true, RTSPTransport: "tcp"},
	}
	a, u, d, err := m.reconcile(context.Background(), want)
	if err != nil || a != 1 || u != 1 || d != 1 {
		t.Fatalf("got a=%d u=%d d=%d err=%v", a, u, d, err)
	}
	if _, ok := paths["pub/test"]; !ok {
		t.Fatal("non-camera path removed")
	}
	if paths["cam/stale"].Source != "rtsp://fresh" {
		t.Fatal("stale path not updated")
	}
	a, u, d, _ = m.reconcile(context.Background(), want)
	if a+u+d != 0 {
		t.Fatal("second run should be a no-op")
	}
}

func TestPathKey(t *testing.T) {
	key := []byte("0123456789abcdef0123456789abcdef")
	cam := "01a22fcb26f5718a801856ff7ca78716"
	mac := hmac.New(sha256.New, key)
	mac.Write([]byte("rtmp:" + cam))
	good := "pub/" + cam + "-" + hex.EncodeToString(mac.Sum(nil))[:32]
	now := time.Now()
	if !decide(authReq{Action: "publish", Path: good, IP: "192.168.0.10"}, key, now) {
		t.Fatal("valid path key refused")
	}
	if decide(authReq{Action: "publish", Path: "pub/" + cam + "-" + strings.Repeat("0", 32), IP: "192.168.0.10"}, key, now) {
		t.Fatal("wrong path key accepted")
	}
	if decide(authReq{Action: "read", Path: good, IP: "192.168.0.10"}, key, now) {
		t.Fatal("a path key must not allow reading")
	}
}

// D78: SRT carries the token as the password of its streamid (publish:pub/{id}:zc8:{token}).
func TestDecideSRT(t *testing.T) {
	key := make([]byte, 32)
	now := time.Unix(1_800_000_000, 0)
	path := "pub/0198111122223333444455556666aaaa"
	tok := mintForTest(key, "publish:", path, now.Add(time.Hour))
	if !decide(authReq{Action: "publish", Protocol: "srt", Path: path, User: "zc8", Password: tok, IP: "203.0.113.9"}, key, now) {
		t.Fatal("srt publish with token as password refused")
	}
	if decide(authReq{Action: "publish", Protocol: "srt", Path: "pub/0198111122223333444455556666bbbb", User: "zc8", Password: tok, IP: "203.0.113.9"}, key, now) {
		t.Fatal("token for another path accepted")
	}
	read := mintForTest(key, "", path, now.Add(time.Hour))
	if !decide(authReq{Action: "read", Protocol: "srt", Path: path, User: "zc8", Password: read, IP: "203.0.113.9"}, key, now) {
		t.Fatal("srt read with play token refused")
	}
}

func mintForTest(key []byte, scope, path string, exp time.Time) string {
	e := strconv.FormatInt(exp.Unix(), 10)
	mac := hmac.New(sha256.New, key)
	mac.Write([]byte(scope + path + "." + e))
	return e + "." + base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}
