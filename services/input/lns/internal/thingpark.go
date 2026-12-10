// ThingPark (Actility) messages, as a ThingPark MQTT connection publishes them to an external broker
// (DECISIONS.md D53): one JSON document per message, its root key saying what it is --
//
//	DevEUI_uplink          an uplink: DevEUI, FPort, FCntUp, payload_hex, Time, LrrRSSI/LrrSNR/Lrrid
//	                       (best base station) and Lrrs.Lrr[] (every base station that heard it)
//	DevEUI_downlink_Sent   a downlink was transmitted by a base station
//	DevEUI_notification    join / reset / DevStatusAns (battery, margin)
//	DevEUI_location        network geolocation
//
// The topic carries no meaning (the connection's uplink topic is configured in ThingPark), so
// everything is read from the document. Numbers may arrive as JSON numbers or strings depending on
// the platform version: both are accepted. Field names follow Actility's LRC-AS message format;
// unknown fields are ignored.
package internal

import (
	"encoding/hex"
	"encoding/json"
	"errors"
	"strconv"
	"strings"
	"time"
)

// ParseThingPark turns one ThingPark message into the same Event the ChirpStack runner handles.
// Kinds: up | txack (downlink sent) | status (notification) | location | other.
func ParseThingPark(payload []byte) (*Event, error) {
	var root map[string]json.RawMessage
	if err := json.Unmarshal(payload, &root); err != nil {
		return nil, err
	}
	kinds := map[string]string{"DevEUI_uplink": "up", "DevEUI_downlink_Sent": "txack", "DevEUI_notification": "status", "DevEUI_location": "location"}
	for key, kind := range kinds {
		body, ok := root[key]
		if !ok {
			continue
		}
		var m map[string]any
		if err := json.Unmarshal(body, &m); err != nil {
			return nil, err
		}
		ev := &Event{Kind: kind, Raw: payload}
		ev.DeviceInfo.DevEUI = strings.ToLower(str(m["DevEUI"]))
		if ev.DeviceInfo.DevEUI == "" {
			return nil, errors.New("ThingPark " + key + " without DevEUI")
		}
		ev.Time = tpTime(str(m["Time"]))
		if kind == "up" {
			if p, ok := intOf(m["FPort"]); ok {
				ev.FPort = &p
			}
			if c, ok := intOf(m["FCntUp"]); ok {
				ev.FCnt = &c
			}
			if h := str(m["payload_hex"]); h != "" {
				b, err := hex.DecodeString(h)
				if err != nil {
					return nil, errors.New("ThingPark payload_hex: " + err.Error())
				}
				ev.Data = b
			}
			ev.RxInfo = tpRx(m)
		}
		if kind == "status" {
			if mg, ok := intOf(m["Margin"]); ok {
				ev.Margin = &mg
			}
			if b, ok := floatOf(m["Battery"]); ok {
				ev.BatteryLevel = &b
			}
		}
		return ev, nil
	}
	return &Event{Kind: "other", Raw: payload, Time: time.Now().UTC()}, nil
}

// Every base station that heard the uplink (Lrrs.Lrr[]), else the best one (Lrrid/LrrRSSI/LrrSNR).
func tpRx(m map[string]any) []RxInfo {
	var out []RxInfo
	if lrrs, ok := m["Lrrs"].(map[string]any); ok {
		list, _ := lrrs["Lrr"].([]any)
		if one, ok := lrrs["Lrr"].(map[string]any); ok {
			list = []any{one}
		}
		for _, x := range list {
			l, ok := x.(map[string]any)
			if !ok {
				continue
			}
			out = append(out, rx(str(l["Lrrid"]), l["LrrRSSI"], l["LrrSNR"]))
		}
	}
	if len(out) == 0 && str(m["Lrrid"]) != "" {
		out = append(out, rx(str(m["Lrrid"]), m["LrrRSSI"], m["LrrSNR"]))
	}
	return out
}

func rx(id string, rssi, snr any) RxInfo {
	r := RxInfo{GatewayID: strings.ToLower(id)}
	if v, ok := floatOf(rssi); ok {
		i := int(v)
		r.RSSI = &i
	}
	if v, ok := floatOf(snr); ok {
		r.SNR = &v
	}
	return r
}

func str(v any) string {
	switch x := v.(type) {
	case string:
		return x
	case float64:
		return strconv.FormatFloat(x, 'f', -1, 64)
	}
	return ""
}

func floatOf(v any) (float64, bool) {
	switch x := v.(type) {
	case float64:
		return x, true
	case string:
		f, err := strconv.ParseFloat(strings.TrimSpace(x), 64)
		return f, err == nil
	}
	return 0, false
}

func intOf(v any) (int, bool) {
	f, ok := floatOf(v)
	return int(f), ok
}

// ThingPark times are ISO 8601 with an offset ("2026-11-23T18:01:02.123+00:00"); missing = now.
func tpTime(s string) time.Time {
	for _, layout := range []string{time.RFC3339Nano, "2006-01-02T15:04:05.999999999-07:00", "2006-01-02T15:04:05.999-0700"} {
		if t, err := time.Parse(layout, s); err == nil {
			return t.UTC()
		}
	}
	return time.Now().UTC()
}
