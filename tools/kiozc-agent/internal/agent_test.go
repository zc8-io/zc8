package internal

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func TestRedactHidesToken(t *testing.T) {
	if got := redact("https://zc8.example.com/d#token=zk1_abc_def"); got != "https://zc8.example.com/d#…" {
		t.Fatalf("redact = %q", got)
	}
}

func TestTokenFileIsPrivate(t *testing.T) {
	a := &Agent{StateDir: filepath.Join(t.TempDir(), "state")}
	if err := a.saveToken("zk1_0123_secret"); err != nil {
		t.Fatal(err)
	}
	st, err := os.Stat(a.tokenPath())
	if err != nil || st.Mode().Perm() != 0o600 {
		t.Fatalf("mode %v err %v", st.Mode().Perm(), err)
	}
	if a.loadToken() != "zk1_0123_secret" {
		t.Fatal("round trip")
	}
	_ = os.WriteFile(a.tokenPath(), []byte("garbage"), 0o600)
	if a.loadToken() != "" {
		t.Fatal("non-display token accepted")
	}
}

func TestBootstrapRevoked(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer good" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		_, _ = w.Write([]byte(`{"display":"d","org":"o","natsUrl":"ws://x","playerUrl":"http://p/d"}`))
	}))
	defer srv.Close()
	api := API{Base: srv.URL}
	if _, err := api.Bootstrap("bad"); err != ErrRevoked {
		t.Fatalf("want ErrRevoked, got %v", err)
	}
	b, err := api.Bootstrap("good")
	if err != nil || b.PlayerURL != "http://p/d" || b.NATSURL == nil || *b.NATSURL != "ws://x" {
		t.Fatalf("bootstrap %+v %v", b, err)
	}
}
