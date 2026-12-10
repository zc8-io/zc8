// ChirpStack v4 MQTT integration events (JSON marshaler), as published on
// application/{applicationId}/device/{devEui}/event/{up|ack|txack|status|join|log}.
// Only the fields services/input/lns uses are decoded; everything else is ignored.
package internal

import (
	"encoding/json"
	"errors"
	"strings"
	"time"
)

type DeviceInfo struct {
	DevEUI          string `json:"devEui"`
	ApplicationID   string `json:"applicationId"`
	ApplicationName string `json:"applicationName"`
	DeviceName      string `json:"deviceName"`
}

type Event struct {
	Kind string // up | ack | txack | status | join | log | ...
	Raw  []byte

	Time        time.Time  `json:"time"`
	DeviceInfo  DeviceInfo `json:"deviceInfo"`
	DR          *int       `json:"dr"`
	FCnt        *int       `json:"fCnt"`
	FPort       *int       `json:"fPort"`
	Data        []byte     `json:"data"` // base64 in JSON -> bytes
	RxInfo      []RxInfo   `json:"rxInfo"`
	QueueItemID string     `json:"queueItemId"`
	// ack
	Acknowledged *bool `json:"acknowledged"`
	// status
	Margin                  *int     `json:"margin"`
	BatteryLevel            *float64 `json:"batteryLevel"`
	BatteryLevelUnavailable bool     `json:"batteryLevelUnavailable"`
	ExternalPowerSource     bool     `json:"externalPowerSource"`
}

type RxInfo struct {
	GatewayID string   `json:"gatewayId"`
	RSSI      *int     `json:"rssi"`
	SNR       *float64 `json:"snr"`
}

// UplinkRx is one gateway that heard an uplink, as stored in lns.uplinks.rx (DECISIONS.md D37).
type UplinkRx struct {
	GatewayID string   `json:"gatewayId"`
	RSSI      *int     `json:"rssi"`
	SNR       *float64 `json:"snr"`
}

// Gateways lists every gateway that heard the uplink (lowercase Gateway IDs, deduplicated, best
// signal kept per gateway).
func (e *Event) Gateways() []UplinkRx {
	out := []UplinkRx{}
	idx := map[string]int{}
	for _, r := range e.RxInfo {
		id := strings.ToLower(r.GatewayID)
		if id == "" {
			continue
		}
		if i, ok := idx[id]; ok {
			if r.RSSI != nil && (out[i].RSSI == nil || *r.RSSI > *out[i].RSSI) {
				out[i].RSSI, out[i].SNR = r.RSSI, r.SNR
			}
			continue
		}
		idx[id] = len(out)
		out = append(out, UplinkRx{GatewayID: id, RSSI: r.RSSI, SNR: r.SNR})
	}
	return out
}

// ParseTopic splits application/{app}/device/{devEui}/event/{kind} (any prefix before
// "application/" is tolerated, e.g. a shared-subscription or custom topic prefix).
func ParseTopic(topic string) (devEUI, kind string, err error) {
	parts := strings.Split(topic, "/")
	for i := 0; i+5 < len(parts); i++ {
		if parts[i] == "application" && parts[i+2] == "device" && parts[i+4] == "event" {
			return strings.ToLower(parts[i+3]), parts[i+5], nil
		}
	}
	return "", "", errors.New("not a ChirpStack event topic: " + topic)
}

func ParseEvent(topic string, payload []byte) (*Event, error) {
	devEUI, kind, err := ParseTopic(topic)
	if err != nil {
		return nil, err
	}
	ev := &Event{Kind: kind, Raw: payload}
	if err := json.Unmarshal(payload, ev); err != nil {
		return nil, err
	}
	if ev.DeviceInfo.DevEUI == "" {
		ev.DeviceInfo.DevEUI = devEUI
	}
	ev.DeviceInfo.DevEUI = strings.ToLower(ev.DeviceInfo.DevEUI)
	if ev.Time.IsZero() {
		ev.Time = time.Now().UTC()
	}
	return ev, nil
}

// Best gateway signal of an uplink.
func (e *Event) Signal() (rssi *int, snr *float64) {
	for _, r := range e.RxInfo {
		if r.RSSI != nil && (rssi == nil || *r.RSSI > *rssi) {
			rssi, snr = r.RSSI, r.SNR
		}
	}
	return
}
