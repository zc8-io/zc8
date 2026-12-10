package internal

import (
	"context"
	"crypto/hmac"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"
	"time"

	integration "github.com/zc8-io/zc8/packages/go-integration"
	proto "github.com/zc8-io/zc8/packages/go-proto"
)

func f(v float64) *float64 { return &v }

func TestToEventFiltersByRoute(t *testing.T) {
	p := proto.DecodedPayload{Org: "o", Device: "d", Visibility: "o", Timestamp: time.Unix(10, 0), Records: []proto.SensorRecord{
		{SensorType: "power_p_total", ValueType: "float", ValueFloat: f(1500)},
		{SensorType: "voltage_u1", ValueType: "float", ValueFloat: f(220)},
	}}
	e := ToEvent(p, func(st string) bool { return st == "power_p_total" })
	if e == nil || len(e.Readings) != 1 || e.Readings[0].Value != 1500.0 {
		t.Fatalf("event %+v", e)
	}
	if ToEvent(p, func(string) bool { return false }) != nil {
		t.Fatal("nothing routed -> no event")
	}
}

func TestWebhookSignedDelivery(t *testing.T) {
	var got struct {
		Service string  `json:"service"`
		Events  []Event `json:"events"`
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		ts, _ := strconv.ParseInt(r.Header.Get("X-Zc8-Timestamp"), 10, 64)
		if !hmac.Equal([]byte(r.Header.Get("X-Zc8-Signature")), []byte(Sign("s3cret", ts, body))) {
			w.WriteHeader(401)
			return
		}
		_ = json.Unmarshal(body, &got)
		w.WriteHeader(204)
	}))
	defer srv.Close()
	s := &HTTPSink{service: "svc", url: srv.URL, method: "POST", contentType: "application/json", authType: "hmac", cred: "s3cret", headers: map[string]string{}, client: srv.Client()}
	if err := s.Deliver(context.Background(), []Event{{Org: "o", Device: "d", Readings: []Reading{{SensorType: "x", Value: 1}}}}); err != nil {
		t.Fatal(err)
	}
	if got.Service != "svc" || len(got.Events) != 1 {
		t.Fatalf("receiver got %+v", got)
	}
	s.cred = "wrong"
	if err := s.Deliver(context.Background(), []Event{{Org: "o", Device: "d"}}); err == nil {
		t.Fatal("a non-2xx answer must fail the batch (so it is retried)")
	}
}

func TestTopicAndBackoff(t *testing.T) {
	if got := Topic("zc8/{org}/{device_key}/data", Event{Org: "o1", Device: "d1"}); got != "zc8/o1/d1/data" {
		t.Fatal(got)
	}
	if backoff(1) != 5*time.Second || backoff(2) != 10*time.Second || backoff(20) != 5*time.Minute {
		t.Fatalf("backoff %s %s %s", backoff(1), backoff(2), backoff(20))
	}
	_ = integration.Entry{}
}
