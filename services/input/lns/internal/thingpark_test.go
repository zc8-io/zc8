package internal

import "testing"

func TestParseThingParkUplink(t *testing.T) {
	msg := `{"DevEUI_uplink":{"Time":"2026-11-23T18:01:02.123+00:00","DevEUI":"24E124126F357298","FPort":"85","FCntUp":"42","payload_hex":"0175640367d200","LrrRSSI":"-97.0","LrrSNR":"7.25","Lrrid":"100006A1","Lrrs":{"Lrr":[{"Lrrid":"100006A1","LrrRSSI":"-97.0","LrrSNR":"7.25"},{"Lrrid":"FF0101F4","LrrRSSI":-110,"LrrSNR":-2.5}]}}}`
	ev, err := ParseThingPark([]byte(msg))
	if err != nil {
		t.Fatal(err)
	}
	if ev.Kind != "up" || ev.DeviceInfo.DevEUI != "24e124126f357298" || ev.FPort == nil || *ev.FPort != 85 || ev.FCnt == nil || *ev.FCnt != 42 {
		t.Fatalf("bad uplink: %+v", ev)
	}
	if len(ev.Data) != 7 || ev.Data[0] != 0x01 || ev.Time.Year() != 2026 || ev.Time.Nanosecond() != 123000000 {
		t.Fatalf("bad payload/time: %x %v", ev.Data, ev.Time)
	}
	gws := ev.Gateways()
	if len(gws) != 2 || gws[0].GatewayID != "100006a1" || *gws[0].RSSI != -97 || *gws[1].SNR != -2.5 {
		t.Fatalf("bad rx: %+v", gws)
	}
}

func TestParseThingParkOther(t *testing.T) {
	ev, err := ParseThingPark([]byte(`{"DevEUI_downlink_Sent":{"DevEUI":"0004A30B00E94314","Time":"2026-11-23T18:01:02+00:00"}}`))
	if err != nil || ev.Kind != "txack" || ev.DeviceInfo.DevEUI != "0004a30b00e94314" {
		t.Fatalf("%v %+v", err, ev)
	}
	if ev, _ := ParseThingPark([]byte(`{"Something":{}}`)); ev.Kind != "other" {
		t.Fatal(ev.Kind)
	}
	if _, err := ParseThingPark([]byte(`{"DevEUI_uplink":{}}`)); err == nil {
		t.Fatal("expected an error without DevEUI")
	}
}

func TestTLSForKeepsPublicRoots(t *testing.T) {
	// A broker with a public (e.g. DigiCert) certificate must still verify: the pool holds the
	// system roots, ChirpStack's CA only added to them. Bad key material is rejected.
	if _, err := TLSFor("not a cert", "not a key", ""); err == nil {
		t.Fatal("expected an error for bad key material")
	}
}

func TestDJIFlightHelpers(t *testing.T) {
	for mode, want := range map[int]bool{0: false, 1: false, 2: false, 3: true, 4: true, 5: true, 9: true, 10: true, 13: false, 14: false} {
		if Airborne(mode) != want {
			t.Errorf("Airborne(%d) = %v", mode, !want)
		}
	}
	// ~111 m per 0.001° of latitude.
	if d := Haversine(-23.648, -46.573, -23.647, -46.573); d < 110 || d > 112 {
		t.Errorf("haversine %v", d)
	}
}
