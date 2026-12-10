package internal

import (
	"testing"
	"time"
)

func TestEnvelope(t *testing.T) {
	port := 85
	ev := &Event{Time: time.Date(2026, 11, 19, 12, 0, 0, 0, time.UTC), FPort: &port, Data: []byte{1, 2, 3}}
	srv := Server{OrgID: "0192F0E3-A1B2-7C3D-8E9F-0A1B2C3D4E5F"}
	subject, env, ok := Envelope(srv, Device{DeviceID: "0192f0e3-a1b2-7c3d-8e9f-0a1b2c3d4e60"}, ev)
	if !ok || subject != "ingest.0192f0e3a1b27c3d8e9f0a1b2c3d4e5f.0192f0e3a1b27c3d8e9f0a1b2c3d4e60" {
		t.Fatalf("subject %q ok=%v", subject, ok)
	}
	if env.Provider != "chirpstackv4" || env.Port != 85 || string(env.Raw) != "\x01\x02\x03" || !env.Timestamp.Equal(ev.Time) {
		t.Fatalf("envelope %+v", env)
	}
	if env.EventID != EventID(env.Device, 85, ev.Time, ev.Data) {
		t.Fatal("event id must be the frame's identity (dedup across redeliveries)")
	}
	if _, _, ok := Envelope(srv, Device{}, ev); ok {
		t.Fatal("an unlinked device has no registry id: never published")
	}
	if _, _, ok := Envelope(srv, Device{DeviceID: "x"}, &Event{Data: []byte{1}}); ok {
		t.Fatal("no fPort: not a data uplink")
	}
}
