package main

import (
	"os"
	"path/filepath"
	"slices"
	"testing"
)

func TestChildEnv(t *testing.T) {
	env := []string{"NATS_URL=nats://n:4222", "NATS_CREDS=/creds/shared", "PARSER__NATS_CREDS=/creds/parser.creds", "HTTP_ADAPTER__PORT=9000", "PATH=/bin"}
	got := ChildEnv(env, "parser")
	if !slices.Contains(got, "NATS_CREDS=/creds/parser.creds") || slices.Contains(got, "NATS_CREDS=/creds/shared") {
		t.Fatalf("override not applied: %v", got)
	}
	if slices.ContainsFunc(got, func(s string) bool { return filepath.Base(s) == s && len(s) > 2 && s[:2] == "HT" }) {
		t.Fatalf("another service's override leaked: %v", got)
	}
	http := ChildEnv(env, "http-adapter")
	if !slices.Contains(http, "PORT=9000") || !slices.Contains(http, "NATS_CREDS=/creds/shared") {
		t.Fatalf("http-adapter env: %v", http)
	}
}

func TestServices(t *testing.T) {
	dir := t.TempDir()
	for _, n := range []string{"parser", "dispatcher", "zc8-edge"} {
		if err := os.WriteFile(filepath.Join(dir, n), nil, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	all, err := services(dir, "")
	if err != nil || !slices.Equal(all, []string{"dispatcher", "parser"}) {
		t.Fatalf("all: %v %v", all, err)
	}
	if _, err := services(dir, "parser,nope"); err == nil {
		t.Fatal("unknown service must fail fast")
	}
}

func TestWithDefaults(t *testing.T) {
	got := WithDefaults([]string{"A=1"}, "parser", "pi")
	if !slices.Contains(got, "PARSER_INSTANCE=pi") {
		t.Fatalf("default instance missing: %v", got)
	}
	kept := WithDefaults([]string{"PARSER_INSTANCE=x", "METRICS_ADDR=:1"}, "parser", "pi")
	if !slices.Equal(kept, []string{"PARSER_INSTANCE=x", "METRICS_ADDR=:1"}) {
		t.Fatalf("explicit instance/metrics port overwritten: %v", kept)
	}
	if m := WithDefaults(nil, "dispatcher", "pi"); !slices.Contains(m, "METRICS_ADDR=:9467") {
		t.Fatalf("metrics port default missing: %v", m)
	}
	if h := WithDefaults(nil, "http-adapter", "pi"); !slices.Contains(h, "ADAPTER_INSTANCE=http-pi") {
		t.Fatalf("http-adapter: %v", h)
	}
}
