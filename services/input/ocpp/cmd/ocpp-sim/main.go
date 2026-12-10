// ocpp-sim: an OCPP 1.6J charger stand-in for testing the CSMS (like tools/device-sim for devices).
// Boots, reports its connectors Available, heartbeats, and obeys RemoteStart/RemoteStopTransaction:
// while charging it sends MeterValues (energy register, power, per-phase current and voltage, SoC).
//
//	go run ./cmd/ocpp-sim -url ws://localhost/ocpp -id CP-TEST-01 -password ... [-power 7400] [-every 5s]
//	   [-rfid TAG]  start once by a local card swipe instead of waiting for a remote start
//	   [-v201]      speak OCPP 2.0.1 (TransactionEvent, RequestStart/StopTransaction) instead of 1.6J
package main

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

type sim struct {
	ws      *websocket.Conn
	wmu     sync.Mutex
	pmu     sync.Mutex
	pending map[string]chan json.RawMessage
	meterWh float64
	powerW  float64
	every   time.Duration
	mu      sync.Mutex
	tx      int
	stop    chan struct{}
	v201    bool
	txID    string // 2.0.1: the transaction id this charger chose
	seq     int
	limitA  float64
}

func id() string { b := make([]byte, 8); _, _ = rand.Read(b); return hex.EncodeToString(b) }
func ts() string { return time.Now().UTC().Format("2006-01-02T15:04:05.000Z") }

func (s *sim) send(frame []any) {
	b, _ := json.Marshal(frame)
	s.wmu.Lock()
	defer s.wmu.Unlock()
	if err := s.ws.WriteMessage(websocket.TextMessage, b); err != nil {
		log.Fatalf("write: %v", err)
	}
}

func (s *sim) call(action string, payload any) json.RawMessage {
	mid := id()
	ch := make(chan json.RawMessage, 1)
	s.pmu.Lock()
	s.pending[mid] = ch
	s.pmu.Unlock()
	s.send([]any{2, mid, action, payload})
	select {
	case r := <-ch:
		log.Printf("<- %s: %s", action, r)
		return r
	case <-time.After(30 * time.Second):
		log.Printf("<- %s: no answer", action)
		return nil
	}
}

func (s *sim) status(connector int, status string) {
	if s.v201 {
		if connector == 0 {
			return
		}
		st := map[string]string{"Preparing": "Occupied", "Charging": "Occupied", "Finishing": "Occupied"}[status]
		if st == "" {
			st = status
		}
		s.call("StatusNotification", map[string]any{"timestamp": ts(), "connectorStatus": st, "evseId": connector, "connectorId": 1})
		return
	}
	s.call("StatusNotification", map[string]any{"connectorId": connector, "errorCode": "NoError", "status": status, "timestamp": ts()})
}

// meterSample: the readings a charging connector reports, as 1.6 or 2.0.1 sampled values.
func (s *sim) meterSample() []map[string]any {
	amps := s.powerW / 3 / 230
	if s.v201 {
		u := func(unit string) map[string]any { return map[string]any{"unit": unit} }
		sv := []map[string]any{
			{"value": s.meterWh, "measurand": "Energy.Active.Import.Register", "unitOfMeasure": u("Wh")},
			{"value": s.powerW, "measurand": "Power.Active.Import", "unitOfMeasure": u("W")},
		}
		for i, ph := range []string{"L1", "L2", "L3"} {
			sv = append(sv, map[string]any{"value": amps + float64(i)*0.1, "measurand": "Current.Import", "phase": ph, "unitOfMeasure": u("A")})
		}
		return sv
	}
	sv := []map[string]any{
		{"value": fmt.Sprintf("%.1f", s.meterWh), "measurand": "Energy.Active.Import.Register", "unit": "Wh", "context": "Sample.Periodic"},
		{"value": fmt.Sprintf("%.1f", s.powerW), "measurand": "Power.Active.Import", "unit": "W"},
		{"value": "64", "measurand": "SoC", "unit": "Percent"},
	}
	for i, ph := range []string{"L1", "L2", "L3"} {
		sv = append(sv, map[string]any{"value": fmt.Sprintf("%.2f", amps+float64(i)*0.1), "measurand": "Current.Import", "phase": ph, "unit": "A"},
			map[string]any{"value": fmt.Sprintf("%.1f", 229.5+float64(i)), "measurand": "Voltage", "phase": ph + "-N", "unit": "V"})
	}
	return sv
}

func (s *sim) txEvent(kind, reason string, connector int, tag string) json.RawMessage {
	s.seq++
	info := map[string]any{"transactionId": s.txID, "chargingState": "Charging"}
	if kind == "Ended" {
		info = map[string]any{"transactionId": s.txID, "chargingState": "Idle", "stoppedReason": reason}
	}
	ev := map[string]any{"eventType": kind, "timestamp": ts(), "triggerReason": map[string]string{"Started": "Authorized", "Updated": "MeterValuePeriodic", "Ended": "RemoteStop"}[kind], "seqNo": s.seq,
		"transactionInfo": info, "evse": map[string]any{"id": connector, "connectorId": 1}, "meterValue": []any{map[string]any{"timestamp": ts(), "sampledValue": s.meterSample()}}}
	if tag != "" {
		ev["idToken"] = map[string]any{"idToken": tag, "type": "ISO14443"}
	}
	return s.call("TransactionEvent", ev)
}

func (s *sim) start(connector int, tag string) {
	if s.v201 {
		s.status(connector, "Preparing")
		s.mu.Lock()
		s.txID = "sim-" + id()
		s.stop = make(chan struct{})
		stop := s.stop
		s.tx = 1
		s.mu.Unlock()
		r := s.txEvent("Started", "", connector, tag)
		var res struct {
			Info struct {
				Status string `json:"status"`
			} `json:"idTokenInfo"`
		}
		_ = json.Unmarshal(r, &res)
		if res.Info.Status != "" && res.Info.Status != "Accepted" {
			log.Printf("token refused (%s)", res.Info.Status)
		}
		go func() {
			t := time.NewTicker(s.every)
			defer t.Stop()
			for {
				select {
				case <-stop:
					return
				case <-t.C:
					s.meterWh += s.powerW * s.every.Hours()
					s.txEvent("Updated", "", connector, "")
				}
			}
		}()
		return
	}
	s.status(connector, "Preparing")
	r := s.call("StartTransaction", map[string]any{"connectorId": connector, "idTag": tag, "meterStart": int(s.meterWh), "timestamp": ts()})
	var res struct {
		TransactionID int `json:"transactionId"`
		IDTagInfo     struct {
			Status string `json:"status"`
		} `json:"idTagInfo"`
	}
	_ = json.Unmarshal(r, &res)
	if res.IDTagInfo.Status != "Accepted" {
		log.Printf("tag refused (%s): not charging", res.IDTagInfo.Status)
		s.status(connector, "Available")
		return
	}
	s.mu.Lock()
	s.tx = res.TransactionID
	s.stop = make(chan struct{})
	stop := s.stop
	s.mu.Unlock()
	s.status(connector, "Charging")
	go func() {
		t := time.NewTicker(s.every)
		defer t.Stop()
		for {
			select {
			case <-stop:
				return
			case <-t.C:
				s.meterWh += s.powerW * s.every.Hours()
				s.call("MeterValues", map[string]any{"connectorId": connector, "transactionId": res.TransactionID, "meterValue": []any{map[string]any{"timestamp": ts(), "sampledValue": s.meterSample()}}})
			}
		}
	}()
}

func (s *sim) finish(connector int, reason string) {
	s.mu.Lock()
	tx := s.tx
	if s.stop != nil {
		close(s.stop)
		s.stop = nil
	}
	s.tx = 0
	s.mu.Unlock()
	if tx == 0 {
		return
	}
	if s.v201 {
		s.txEvent("Ended", reason, connector, "")
		s.status(connector, "Available")
		return
	}
	s.status(connector, "Finishing")
	s.call("StopTransaction", map[string]any{"transactionId": tx, "meterStop": int(s.meterWh), "timestamp": ts(), "reason": reason})
	s.status(connector, "Available")
}

// onCall answers the CSMS's requests.
func (s *sim) onCall(mid, action string, payload json.RawMessage) {
	log.Printf("-> CSMS %s %s", action, payload)
	answer := func(v any) { s.send([]any{3, mid, v}) }
	switch action {
	case "RequestStartTransaction":
		var p struct {
			EvseID  int `json:"evseId"`
			IDToken struct {
				IDToken string `json:"idToken"`
			} `json:"idToken"`
		}
		_ = json.Unmarshal(payload, &p)
		s.mu.Lock()
		busy := s.tx != 0
		s.mu.Unlock()
		if busy {
			answer(map[string]any{"status": "Rejected"})
			return
		}
		answer(map[string]any{"status": "Accepted"})
		go s.start(max(p.EvseID, 1), p.IDToken.IDToken)
	case "RequestStopTransaction":
		var p struct {
			TransactionID string `json:"transactionId"`
		}
		_ = json.Unmarshal(payload, &p)
		s.mu.Lock()
		ok := p.TransactionID == s.txID && s.tx != 0
		s.mu.Unlock()
		if !ok {
			answer(map[string]any{"status": "Rejected"})
			return
		}
		answer(map[string]any{"status": "Accepted"})
		go s.finish(1, "Remote")
	case "SetVariables":
		answer(map[string]any{"setVariableResult": []any{}})
	case "SetChargingProfile":
		// Follow the limit (A on 3 x 230 V): the simulated car draws what it's allowed.
		var lim float64
		var p16 struct {
			P struct {
				S struct {
					Periods []struct {
						Limit float64 `json:"limit"`
					} `json:"chargingSchedulePeriod"`
				} `json:"chargingSchedule"`
			} `json:"csChargingProfiles"`
		}
		var p201 struct {
			P struct {
				S []struct {
					Periods []struct {
						Limit float64 `json:"limit"`
					} `json:"chargingSchedulePeriod"`
				} `json:"chargingSchedule"`
			} `json:"chargingProfile"`
		}
		if json.Unmarshal(payload, &p16) == nil && len(p16.P.S.Periods) > 0 {
			lim = p16.P.S.Periods[0].Limit
		} else if json.Unmarshal(payload, &p201) == nil && len(p201.P.S) > 0 && len(p201.P.S[0].Periods) > 0 {
			lim = p201.P.S[0].Periods[0].Limit
		}
		s.limitA = lim
		s.powerW = lim * 3 * 230
		log.Printf("limit %.1f A -> drawing %.0f W", lim, s.powerW)
		answer(map[string]any{"status": "Accepted"})
	case "RemoteStartTransaction":
		var p struct {
			ConnectorID int    `json:"connectorId"`
			IDTag       string `json:"idTag"`
		}
		_ = json.Unmarshal(payload, &p)
		if p.ConnectorID == 0 {
			p.ConnectorID = 1
		}
		s.mu.Lock()
		busy := s.tx != 0
		s.mu.Unlock()
		if busy {
			answer(map[string]any{"status": "Rejected"})
			return
		}
		answer(map[string]any{"status": "Accepted"})
		go s.start(p.ConnectorID, p.IDTag)
	case "RemoteStopTransaction":
		var p struct {
			TransactionID int `json:"transactionId"`
		}
		_ = json.Unmarshal(payload, &p)
		s.mu.Lock()
		ok := p.TransactionID == s.tx && s.tx != 0
		s.mu.Unlock()
		if !ok {
			answer(map[string]any{"status": "Rejected"})
			return
		}
		answer(map[string]any{"status": "Accepted"})
		go s.finish(1, "Remote")
	case "UnlockConnector":
		answer(map[string]any{"status": "Unlocked"})
	case "GetConfiguration":
		answer(map[string]any{"configurationKey": []any{}})
	default:
		answer(map[string]any{"status": "Accepted"})
	}
}

func main() {
	url := flag.String("url", "ws://localhost/ocpp", "CSMS base URL (the charge point id is appended)")
	cpid := flag.String("id", "CP-TEST-01", "charge point id")
	password := flag.String("password", os.Getenv("OCPP_SIM_PASSWORD"), "Basic-auth password (or OCPP_SIM_PASSWORD)")
	power := flag.Float64("power", 7400, "charging power, W")
	every := flag.Duration("every", 5*time.Second, "meter value interval while charging")
	rfid := flag.String("rfid", "", "start once with this local tag right after booting")
	v201 := flag.Bool("v201", false, "speak OCPP 2.0.1 instead of 1.6J")
	flag.Parse()

	h := http.Header{}
	proto := "ocpp1.6"
	if *v201 {
		proto = "ocpp2.0.1"
	}
	h.Set("Sec-WebSocket-Protocol", proto)
	h.Set("Authorization", "Basic "+base64.StdEncoding.EncodeToString([]byte(*cpid+":"+*password)))
	target := strings.TrimRight(*url, "/") + "/" + *cpid
	ws, resp, err := websocket.DefaultDialer.Dial(target, h)
	if err != nil {
		code := 0
		if resp != nil {
			code = resp.StatusCode
		}
		log.Fatalf("connect %s: %v (HTTP %d)", target, err, code)
	}
	log.Printf("connected to %s (subprotocol %q)", target, ws.Subprotocol())
	s := &sim{ws: ws, pending: map[string]chan json.RawMessage{}, meterWh: 1_000_000, powerW: *power, every: *every, v201: *v201}
	go func() {
		for {
			_, data, err := ws.ReadMessage()
			if err != nil {
				log.Fatalf("read: %v", err)
			}
			var f []json.RawMessage
			if json.Unmarshal(data, &f) != nil || len(f) < 3 {
				continue
			}
			var typ int
			var mid string
			_ = json.Unmarshal(f[0], &typ)
			_ = json.Unmarshal(f[1], &mid)
			switch typ {
			case 2:
				var action string
				_ = json.Unmarshal(f[2], &action)
				go s.onCall(mid, action, f[3])
			case 3, 4:
				s.pmu.Lock()
				ch := s.pending[mid]
				s.pmu.Unlock()
				if ch != nil {
					if typ == 4 {
						ch <- json.RawMessage(fmt.Sprintf(`{"error":%s}`, f[2]))
					} else {
						ch <- f[2]
					}
				}
			}
		}
	}()
	if s.v201 {
		s.call("BootNotification", map[string]any{"reason": "PowerUp", "chargingStation": map[string]any{"vendorName": "zc8", "model": "ocpp-sim", "serialNumber": *cpid, "firmwareVersion": "sim-201"}})
	} else {
		s.call("BootNotification", map[string]any{"chargePointVendor": "zc8", "chargePointModel": "ocpp-sim", "chargePointSerialNumber": *cpid, "firmwareVersion": "sim-1"})
	}
	s.status(0, "Available")
	s.status(1, "Available")
	if *rfid != "" {
		if s.v201 {
			s.call("Authorize", map[string]any{"idToken": map[string]any{"idToken": *rfid, "type": "ISO14443"}})
		} else {
			s.call("Authorize", map[string]any{"idTag": *rfid})
		}
		go s.start(1, *rfid)
	}
	go func() {
		for range time.Tick(60 * time.Second) {
			s.call("Heartbeat", map[string]any{})
		}
	}()
	sig := make(chan os.Signal, 1)
	signal.Notify(sig, os.Interrupt)
	<-sig
	s.finish(1, "Local")
}
