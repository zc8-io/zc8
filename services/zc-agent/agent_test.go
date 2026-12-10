package main

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/nats-io/nats.go"
)

func TestRewrite(t *testing.T) {
	site := siteInfo{ID: strings.Repeat("s", 32), OrgID: strings.Repeat("b", 32)}
	hdr := nats.Header{}
	hdr.Set(nats.MsgIdHdr, "evt-1")
	m := rewrite("data."+strings.Repeat("a", 32)+".team1.o.dev1", []byte(`{"event_id":"evt-1","org":"local","team":"team1","future_field":7}`), hdr, site)
	if m == nil || m.Subject != "data."+site.OrgID+".team1.o.dev1" {
		t.Fatalf("subject %v", m)
	}
	var p map[string]any
	_ = json.Unmarshal(m.Data, &p)
	if p["org"] != site.OrgID || p["team"] != "team1" || p["future_field"] != float64(7) {
		t.Fatalf("payload %v", p)
	}
	if m.Header.Get(nats.MsgIdHdr) != "evt-1" || m.Header.Get("Zc8-Site") != site.ID {
		t.Fatalf("headers %v", m.Header)
	}
	if rewrite("rt.x.y", nil, nil, site) != nil {
		t.Fatal("a non-data subject was relayed")
	}
	// no Nats-Msg-Id at the site: the event id deduplicates
	m = rewrite("data.a.t.o.d", []byte(`{"event_id":"evt-2"}`), nats.Header{}, site)
	if m.Header.Get(nats.MsgIdHdr) != "evt-2" {
		t.Fatal("no dedupe id")
	}
}

func TestOverrideYAML(t *testing.T) {
	y := overrideYAML(map[string]string{"web": "zc8/web@sha256:bb", "api": "zc8/api@sha256:aa"})
	want := "services:\n  api:\n    image: zc8/api@sha256:aa\n  web:\n    image: zc8/web@sha256:bb\n"
	if !strings.HasSuffix(y, want) {
		t.Fatalf("got\n%s", y)
	}
	if !strings.Contains(overrideYAML(nil), "services:\n  {}") {
		t.Fatal("empty override")
	}
}
