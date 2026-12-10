package internal

import "testing"

func TestParseUp(t *testing.T) {
	payload := []byte(`{"deduplicationId":"x","time":"2026-11-16T12:00:00Z","deviceInfo":{"applicationId":"5239fc35","devEui":"0004A30B00E94314","deviceName":"Sprinkler_1"},"dr":2,"fCnt":41,"fPort":100,"data":"AFQ=","rxInfo":[{"gatewayId":"7276FF00080801DB","rssi":-110,"snr":-3.5},{"gatewayId":"c0ba1ffffe02a476","rssi":-90,"snr":7},{"gatewayId":"7276ff00080801db","rssi":-100,"snr":1}]}`)
	ev, err := ParseEvent("application/5239fc35/device/0004a30b00e94314/event/up", payload)
	if err != nil {
		t.Fatal(err)
	}
	if ev.Kind != "up" || ev.DeviceInfo.DevEUI != "0004a30b00e94314" || *ev.FCnt != 41 || *ev.FPort != 100 || *ev.DR != 2 {
		t.Fatalf("bad event %+v", ev)
	}
	if string(ev.Data) != "\x00\x54" {
		t.Fatalf("data = %x", ev.Data)
	}
	gws := ev.Gateways()
	if len(gws) != 2 || gws[0].GatewayID != "7276ff00080801db" || *gws[0].RSSI != -100 || gws[1].GatewayID != "c0ba1ffffe02a476" {
		t.Fatalf("gateways %+v", gws)
	}
	rssi, snr := ev.Signal()
	if *rssi != -90 || *snr != 7 {
		t.Fatalf("signal %d %f", *rssi, *snr)
	}
}

func TestParseAckAndStatus(t *testing.T) {
	ev, err := ParseEvent("application/a/device/0011223344556677/event/ack", []byte(`{"time":"2026-11-16T12:00:00Z","deviceInfo":{"devEui":"0011223344556677"},"queueItemId":"9b1c","acknowledged":false,"fCntDown":3}`))
	if err != nil || ev.Kind != "ack" || ev.QueueItemID != "9b1c" || ev.Acknowledged == nil || *ev.Acknowledged {
		t.Fatalf("ack %+v %v", ev, err)
	}
	ev, err = ParseEvent("application/a/device/0011223344556677/event/status", []byte(`{"deviceInfo":{"devEui":"0011223344556677"},"margin":7,"batteryLevel":75.5}`))
	if err != nil || *ev.Margin != 7 || *ev.BatteryLevel != 75.5 || ev.Time.IsZero() {
		t.Fatalf("status %+v %v", ev, err)
	}
	if _, err := ParseEvent("device/x/telemetry", nil); err == nil {
		t.Fatal("expected topic error")
	}
}
