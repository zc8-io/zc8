package main

// D71: one gateway config everywhere. infra/mediamtx/ is the source; the Helm chart (which can only read
// files inside itself) and the docs' served files (built from a pruned repo without infra/) carry copies.
// This test fails when a copy drifts -- edit infra/mediamtx/, then copy it over.

import (
	"os"
	"strings"
	"testing"
)

func read(t *testing.T, p string) string {
	t.Helper()
	b, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// stripHeader drops leading comment lines that only say "this is a copy".
func stripHeader(s string) string {
	for strings.HasPrefix(s, "# COPY") || strings.HasPrefix(s, "# files inside") {
		s = s[strings.IndexByte(s, '\n')+1:]
	}
	return s
}

func TestGatewayFileCopies(t *testing.T) {
	const src = "../../infra/mediamtx/"
	cases := []struct{ copy, from string }{
		{"../../deploy/helm/zc8/files/mediamtx.yml", "mediamtx.yml"},
		{"../../apps/docs/public/files/media/mediamtx.yml", "mediamtx.yml"},
		{"../../apps/docs/public/files/media/gateway-compose.yaml", "gateway-compose.yaml"},
	}
	for _, c := range cases {
		if stripHeader(read(t, c.copy)) != read(t, src+c.from) {
			t.Errorf("%s differs from %s%s: copy it over (cp %s%s %s)", c.copy, src, c.from, src, c.from, c.copy)
		}
	}
}
