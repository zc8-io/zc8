package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
)

func TestRingAndMask(t *testing.T) {
	r := newRing()
	for i := 0; i < ringSize+5; i++ {
		r.add("line")
	}
	r.add("source rtsp://admin:s3cr3t@10.0.0.5:554/cam bad status code: 404")
	got := r.last(2, "404")
	if len(got) != 1 || strings.Contains(got[0], "s3cr3t") {
		t.Fatalf("%v", got)
	}
	if m := mask("rtsp://admin:s3cr3t@10.0.0.5:554/x"); m != "rtsp://admin:***@10.0.0.5:554/x" {
		t.Fatal(m)
	}
	if n := len(r.last(5000, "")); n != ringSize {
		t.Fatalf("ring holds %d", n)
	}
}

func TestNewer(t *testing.T) {
	for _, c := range []struct {
		a, b string
		want bool
	}{{"0.5.0", "0.4.9", true}, {"0.10.0", "0.9.0", true}, {"1.0.0", "1.0.0", false}, {"0.4.0", "0.5.0", false}} {
		if newer(c.a, c.b) != c.want {
			t.Fatalf("newer(%s,%s)", c.a, c.b)
		}
	}
}

// applyGlobal patches only the keys whose value differs.
func TestApplyGlobal(t *testing.T) {
	var patched map[string]any
	cur := map[string]any{"logLevel": "info", "readTimeout": "10s", "webrtcAdditionalHosts": []string{"a"}}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v3/config/global/get":
			_ = json.NewEncoder(w).Encode(cur)
		case "/v3/config/global/patch":
			_ = json.NewDecoder(r.Body).Decode(&patched)
			for k, v := range patched {
				cur[k] = v
			}
		}
	}))
	defer srv.Close()
	m := mtx{base: srv.URL, client: srv.Client()}
	keys, err := m.applyGlobal(context.Background(), map[string]any{"logLevel": "info", "readTimeout": "20s", "webrtcAdditionalHosts": []string{"a"}})
	if err != nil || len(keys) != 1 || keys[0] != "readTimeout" || patched["readTimeout"] != "20s" || len(patched) != 1 {
		t.Fatalf("keys=%v patched=%v err=%v", keys, patched, err)
	}
	// zc8 drops the setting: MediaMTX's own value comes back
	patched = nil
	if keys, err := m.applyGlobal(context.Background(), map[string]any{"logLevel": "info"}); err != nil || len(keys) != 1 || patched["readTimeout"] != "10s" {
		t.Fatalf("restore: keys=%v patched=%v err=%v", keys, patched, err)
	}
}

func TestDownloadVerifies(t *testing.T) {
	body := []byte("#!/bin/sh\necho new\n")
	sum := sha256.Sum256(body)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer tok" {
			w.WriteHeader(401)
			return
		}
		_, _ = w.Write(body)
	}))
	defer srv.Close()
	t.Setenv("STATE_DIR", t.TempDir())
	p, err := download(context.Background(), srv.URL, "tok", updateArgs{Version: "9.9.9", SHA256: hex.EncodeToString(sum[:]), Path: "/api/tv/agent/download/9.9.9/linux-amd64"})
	if err != nil {
		t.Fatal(err)
	}
	f, _ := os.Open(p)
	got, _ := io.ReadAll(f)
	f.Close()
	if string(got) != string(body) {
		t.Fatal("content")
	}
	if _, err := download(context.Background(), srv.URL, "tok", updateArgs{Version: "9.9.8", SHA256: strings.Repeat("0", 64), Path: "/api/x"}); err == nil || !strings.Contains(err.Error(), "checksum") {
		t.Fatalf("bad checksum accepted: %v", err)
	}
}
