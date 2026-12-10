// Package internal is zc8's small CSMS (Charging Station Management System) for OCPP 1.6J
// (DECISIONS.md D57/D60). Chargers connect to wss://{host}/ocpp/{chargePointId} (also /ocpp16/,
// /ocpp16j/), subprotocol "ocpp1.6", with HTTP Basic auth = chargePointId + the password apps/api
// issued (Security Profile 1 over ws, 2 over wss). Per charger:
//
//	BootNotification      -> vendor/model/serial/firmware; Accepted, then the meter sampling is set
//	Heartbeat             -> last seen
//	StatusNotification    -> ev.connectors
//	Authorize             -> ev.id_tags (a member's app tag or an RFID card of the charger's org)
//	Start/StopTransaction -> ev.sessions (transaction ids from ev.transaction_seq, price copied in)
//	MeterValues           -> ingest.{org}.{device} (provider "ocpp": the parser decodes it into
//	                         energy_a_plus, power_*, current_*, voltage_*...) + the session's progress
//
// Commands from apps/api: a NATS request on ocpp.cmd.{device} -- the replica holding that charger's
// socket subscribes while it is connected (no queue group), sends the OCPP call and answers with the
// charger's reply, so apps/api never needs to know which replica has the charger.
package internal

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
	"github.com/nats-io/nats.go"
	"github.com/nats-io/nats.go/jetstream"

	"github.com/zc8-io/zc8/packages/go-infra/nats/obs"
	proto "github.com/zc8-io/zc8/packages/go-proto"
)

const (
	callType   = 2
	resultType = 3
	errorType  = 4
)

var (
	mConnected = obs.NewGauge("zc8_ocpp_connected", "Chargers connected to this CSMS replica.")
	mMessages  = obs.NewCounter("zc8_ocpp_messages_total", "OCPP calls received from chargers, by action.", "action")
	mCommands  = obs.NewCounter("zc8_ocpp_commands_total", "Commands sent to chargers, by action and outcome.", "action", "outcome")
)

// Commands apps/api may send (anything else is refused before it reaches a charger).
var allowedCommands = map[string]bool{
	"RemoteStartTransaction": true, "RemoteStopTransaction": true, "Reset": true, "UnlockConnector": true,
	"ChangeAvailability": true, "TriggerMessage": true, "ChangeConfiguration": true, "GetConfiguration": true,
	// Smart charging (apps/api src/ev/smart.ts): a session's power limit.
	"SetChargingProfile": true, "ClearChargingProfile": true,
}

type CSMS struct {
	Store Store
	NC    *nats.Conn
	JS    jetstream.JetStream
	// MeterInterval / Measurands: what each charger is asked to sample after it boots (OCPP
	// MeterValueSampleInterval / MeterValuesSampledData). Set explicitly rather than probed: some
	// firmware (ABB Terra AC <= 1.8.21) answers badly to measurand auto-detection.
	MeterInterval int
	Measurands    string
	Heartbeat     int

	mu    sync.Mutex
	conns map[string]*conn // charge point id -> live connection
}

type conn struct {
	c       Charger
	v201    bool // speaking OCPP 2.0.1 (else 1.6)
	ws      *websocket.Conn
	wmu     sync.Mutex
	pmu     sync.Mutex
	pending map[string]chan reply
	sub     *nats.Subscription
	done    chan struct{}
}

type reply struct {
	payload json.RawMessage
	errCode string
	errDesc string
}

var upgrader = websocket.Upgrader{
	// 1.6 first: a charger offering both gets 1.6, the version most chargers implement best.
	Subprotocols:    []string{"ocpp1.6", "ocpp2.0.1"},
	CheckOrigin:     func(*http.Request) bool { return true }, // chargers send no browser Origin
	ReadBufferSize:  8192,
	WriteBufferSize: 8192,
}

func sha(s string) string {
	h := sha256.Sum256([]byte(s))
	return hex.EncodeToString(h[:])
}

// chargePointID: the last path segment after /ocpp/, /ocpp16/ or /ocpp16j/.
func chargePointID(path string) string {
	for _, p := range []string{"/ocpp16j/", "/ocpp16/", "/ocpp/"} {
		if strings.HasPrefix(path, p) {
			id := strings.Trim(strings.TrimPrefix(path, p), "/")
			if id != "" && !strings.Contains(id, "/") {
				return id
			}
		}
	}
	return ""
}

func offers(r *http.Request, proto string) (bool, bool) {
	header := r.Header.Get("Sec-WebSocket-Protocol")
	if strings.TrimSpace(header) == "" {
		return false, false
	}
	for _, p := range strings.Split(header, ",") {
		if strings.TrimSpace(p) == proto {
			return true, true
		}
	}
	return true, false
}

func (s *CSMS) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	cpid := chargePointID(r.URL.Path)
	if cpid == "" {
		http.Error(w, "use /ocpp/{chargePointId}", http.StatusNotFound)
		return
	}
	if offered, ok16 := offers(r, "ocpp1.6"); offered && !ok16 {
		if _, ok201 := offers(r, "ocpp2.0.1"); !ok201 {
			http.Error(w, "subprotocol ocpp1.6 or ocpp2.0.1 required", http.StatusBadRequest)
			return
		}
	}
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	c, err := s.Store.ChargerByCPID(ctx, cpid)
	cancel()
	if err != nil {
		if !errors.Is(err, ErrUnknown) {
			log.Printf("[ocpp] %s: lookup: %v", cpid, err)
		}
		w.Header().Set("WWW-Authenticate", `Basic realm="zc8 OCPP"`)
		http.Error(w, "unknown charge point", http.StatusUnauthorized)
		return
	}
	user, pass, ok := r.BasicAuth()
	if !ok || user != cpid || c.PasswordSHA256 == "" || subtle.ConstantTimeCompare([]byte(sha(pass)), []byte(c.PasswordSHA256)) != 1 {
		w.Header().Set("WWW-Authenticate", `Basic realm="zc8 OCPP"`)
		http.Error(w, "bad credentials", http.StatusUnauthorized)
		log.Printf("[ocpp] %s: refused (bad or missing credentials)", cpid)
		return
	}
	ws, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		log.Printf("[ocpp] %s: upgrade: %v", cpid, err)
		return
	}
	s.serve(c, ws)
}

func (s *CSMS) serve(c Charger, ws *websocket.Conn) {
	cn := &conn{c: c, ws: ws, v201: ws.Subprotocol() == "ocpp2.0.1", pending: map[string]chan reply{}, done: make(chan struct{})}
	s.mu.Lock()
	if s.conns == nil {
		s.conns = map[string]*conn{}
	}
	if old := s.conns[c.ChargePointID]; old != nil {
		_ = old.ws.Close() // a charger that reconnects replaces its stale socket
	}
	s.conns[c.ChargePointID] = cn
	s.mu.Unlock()
	mConnected.Add(1)
	proto := ws.Subprotocol()
	if proto == "" {
		proto = "ocpp1.6" // a charger that offered no subprotocol is treated as 1.6
	}
	log.Printf("[ocpp] %s (%s) connected, %s", c.ChargePointID, c.Name, proto)
	ctx := context.Background()
	_ = s.Store.Connected(ctx, c.ID, true, proto)
	if s.NC != nil {
		sub, err := s.NC.Subscribe("ocpp.cmd."+token(c.DeviceID), func(m *nats.Msg) { s.command(cn, m) })
		if err != nil {
			log.Printf("[ocpp] %s: commands subscribe: %v", c.ChargePointID, err)
		} else {
			cn.sub = sub
		}
	}
	go s.keepalive(cn)
	defer func() {
		close(cn.done)
		if cn.sub != nil {
			_ = cn.sub.Unsubscribe()
		}
		s.mu.Lock()
		if s.conns[c.ChargePointID] == cn {
			delete(s.conns, c.ChargePointID)
			_ = s.Store.Connected(ctx, c.ID, false, "")
		}
		s.mu.Unlock()
		mConnected.Add(-1)
		_ = ws.Close()
		log.Printf("[ocpp] %s disconnected", c.ChargePointID)
	}()
	// A silent charger is gone after 3 heartbeats (pongs to our pings count as life too).
	idle := time.Duration(3*max(s.Heartbeat, 60)) * time.Second
	ws.SetPongHandler(func(string) error { return ws.SetReadDeadline(time.Now().Add(idle)) })
	for {
		_ = ws.SetReadDeadline(time.Now().Add(idle))
		_, data, err := ws.ReadMessage()
		if err != nil {
			return
		}
		s.handle(cn, data)
	}
}

// keepalive: WebSocket pings every 30 s, so proxies (Caddy, Kong: 60 s idle default) keep the socket.
func (s *CSMS) keepalive(cn *conn) {
	t := time.NewTicker(30 * time.Second)
	defer t.Stop()
	for {
		select {
		case <-cn.done:
			return
		case <-t.C:
			cn.wmu.Lock()
			err := cn.ws.WriteControl(websocket.PingMessage, nil, time.Now().Add(5*time.Second))
			cn.wmu.Unlock()
			if err != nil {
				return
			}
		}
	}
}

func (cn *conn) write(frame []any) error {
	b, err := json.Marshal(frame)
	if err != nil {
		return err
	}
	cn.wmu.Lock()
	defer cn.wmu.Unlock()
	_ = cn.ws.SetWriteDeadline(time.Now().Add(10 * time.Second))
	return cn.ws.WriteMessage(websocket.TextMessage, b)
}

func newID() string {
	b := make([]byte, 12)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

// call sends one CSMS -> charger request and waits for its answer.
func (cn *conn) call(action string, payload any, timeout time.Duration) (json.RawMessage, error) {
	id := newID()
	ch := make(chan reply, 1)
	cn.pmu.Lock()
	cn.pending[id] = ch
	cn.pmu.Unlock()
	defer func() {
		cn.pmu.Lock()
		delete(cn.pending, id)
		cn.pmu.Unlock()
	}()
	if err := cn.write([]any{callType, id, action, payload}); err != nil {
		return nil, err
	}
	select {
	case r := <-ch:
		if r.errCode != "" {
			return nil, fmt.Errorf("%s: %s", r.errCode, r.errDesc)
		}
		return r.payload, nil
	case <-time.After(timeout):
		return nil, errors.New("the charger didn't answer in time")
	case <-cn.done:
		return nil, errors.New("the charger disconnected")
	}
}

func (s *CSMS) handle(cn *conn, data []byte) {
	var frame []json.RawMessage
	if err := json.Unmarshal(data, &frame); err != nil || len(frame) < 3 {
		log.Printf("[ocpp] %s: not an OCPP-J frame", cn.c.ChargePointID)
		return
	}
	var typ int
	var id string
	_ = json.Unmarshal(frame[0], &typ)
	_ = json.Unmarshal(frame[1], &id)
	switch typ {
	case callType:
		if len(frame) < 4 {
			return
		}
		var action string
		_ = json.Unmarshal(frame[2], &action)
		mMessages.Inc(action)
		var res any
		var code, desc string
		if cn.v201 {
			res, code, desc = s.dispatch201(cn, action, frame[3])
		} else {
			res, code, desc = s.dispatch(cn, action, frame[3])
		}
		if code != "" {
			_ = cn.write([]any{errorType, id, code, desc, map[string]any{}})
			return
		}
		_ = cn.write([]any{resultType, id, res})
	case resultType, errorType:
		cn.pmu.Lock()
		ch := cn.pending[id]
		cn.pmu.Unlock()
		if ch == nil {
			return
		}
		if typ == resultType {
			ch <- reply{payload: frame[2]}
		} else {
			var code, desc string
			_ = json.Unmarshal(frame[2], &code)
			if len(frame) > 3 {
				_ = json.Unmarshal(frame[3], &desc)
			}
			ch <- reply{errCode: code, errDesc: desc}
		}
	}
}

func now() string { return time.Now().UTC().Format("2006-01-02T15:04:05.000Z") }

func parseTime(s string) time.Time {
	if t, err := time.Parse(time.RFC3339Nano, s); err == nil {
		return t.UTC()
	}
	return time.Now().UTC()
}

type sampledValue struct {
	Value     string `json:"value"`
	Measurand string `json:"measurand,omitempty"`
	Unit      string `json:"unit,omitempty"`
	Phase     string `json:"phase,omitempty"`
	Context   string `json:"context,omitempty"`
	Format    string `json:"format,omitempty"`
	Location  string `json:"location,omitempty"`
}
type meterValue struct {
	Timestamp    string         `json:"timestamp"`
	SampledValue []sampledValue `json:"sampledValue"`
}

// dispatch answers one charger -> CSMS call: (result, "", "") or (nil, OCPP error code, description).
func (s *CSMS) dispatch(cn *conn, action string, raw json.RawMessage) (any, string, string) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	c := cn.c
	switch action {
	case "BootNotification":
		var p struct {
			Vendor   string `json:"chargePointVendor"`
			Model    string `json:"chargePointModel"`
			Serial   string `json:"chargePointSerialNumber"`
			Box      string `json:"chargeBoxSerialNumber"`
			Firmware string `json:"firmwareVersion"`
		}
		if json.Unmarshal(raw, &p) != nil {
			return nil, "FormationViolation", "bad BootNotification"
		}
		serial := p.Serial
		if serial == "" {
			serial = p.Box
		}
		if err := s.Store.Boot(ctx, c.ID, p.Vendor, p.Model, serial, p.Firmware); err != nil {
			log.Printf("[ocpp] %s: boot: %v", c.ChargePointID, err)
		}
		log.Printf("[ocpp] %s boot: %s %s fw %s", c.ChargePointID, p.Vendor, p.Model, p.Firmware)
		go s.configure(cn)
		return map[string]any{"status": "Accepted", "currentTime": now(), "interval": s.Heartbeat}, "", ""
	case "Heartbeat":
		_ = s.Store.Seen(ctx, c.ID)
		return map[string]any{"currentTime": now()}, "", ""
	case "StatusNotification":
		var p struct {
			ConnectorID int    `json:"connectorId"`
			Status      string `json:"status"`
			ErrorCode   string `json:"errorCode"`
			Info        string `json:"info"`
			Vendor      string `json:"vendorErrorCode"`
		}
		if json.Unmarshal(raw, &p) != nil || p.Status == "" {
			return nil, "FormationViolation", "bad StatusNotification"
		}
		errCode := p.ErrorCode
		if errCode == "NoError" {
			errCode = ""
		}
		info := strings.TrimSpace(strings.Join([]string{p.Info, p.Vendor}, " "))
		if err := s.Store.Status(ctx, c, p.ConnectorID, p.Status, errCode, info); err != nil {
			log.Printf("[ocpp] %s: status: %v", c.ChargePointID, err)
		}
		_ = s.Store.Seen(ctx, c.ID)
		return map[string]any{}, "", ""
	case "Authorize":
		var p struct {
			IDTag string `json:"idTag"`
		}
		_ = json.Unmarshal(raw, &p)
		ok, _, err := s.Store.TagAccepted(ctx, c.OrgID, p.IDTag)
		if err != nil {
			log.Printf("[ocpp] %s: authorize: %v", c.ChargePointID, err)
		}
		return map[string]any{"idTagInfo": map[string]any{"status": tagStatus(ok)}}, "", ""
	case "StartTransaction":
		var p struct {
			ConnectorID int     `json:"connectorId"`
			IDTag       string  `json:"idTag"`
			MeterStart  float64 `json:"meterStart"`
			Timestamp   string  `json:"timestamp"`
		}
		if json.Unmarshal(raw, &p) != nil {
			return nil, "FormationViolation", "bad StartTransaction"
		}
		ok, user, err := s.Store.TagAccepted(ctx, c.OrgID, p.IDTag)
		if err != nil {
			return nil, "InternalError", "tag lookup failed"
		}
		// A transaction id is due even for a refused tag (OCPP 1.6 §5.15); the session records it as not authorized.
		tx, err := s.Store.StartSession(ctx, c, p.ConnectorID, p.IDTag, user, ok, p.MeterStart, parseTime(p.Timestamp), "")
		if err != nil {
			log.Printf("[ocpp] %s: start: %v", c.ChargePointID, err)
			return nil, "InternalError", "could not record the transaction"
		}
		log.Printf("[ocpp] %s connector %d: transaction %d started (tag %s, %s)", c.ChargePointID, p.ConnectorID, tx, maskTag(p.IDTag), tagStatus(ok))
		return map[string]any{"transactionId": tx, "idTagInfo": map[string]any{"status": tagStatus(ok)}}, "", ""
	case "MeterValues":
		var p struct {
			ConnectorID   int          `json:"connectorId"`
			TransactionID *int         `json:"transactionId"`
			MeterValue    []meterValue `json:"meterValue"`
		}
		if json.Unmarshal(raw, &p) != nil {
			return nil, "FormationViolation", "bad MeterValues"
		}
		s.meters(ctx, c, p.ConnectorID, p.TransactionID, p.MeterValue)
		return map[string]any{}, "", ""
	case "StopTransaction":
		var p struct {
			TransactionID int          `json:"transactionId"`
			MeterStop     float64      `json:"meterStop"`
			Timestamp     string       `json:"timestamp"`
			Reason        string       `json:"reason"`
			Data          []meterValue `json:"transactionData"`
		}
		if json.Unmarshal(raw, &p) != nil {
			return nil, "FormationViolation", "bad StopTransaction"
		}
		if len(p.Data) > 0 {
			tx := p.TransactionID
			s.meters(ctx, c, 0, &tx, p.Data)
		}
		if err := s.Store.StopSession(ctx, c.ID, p.TransactionID, p.MeterStop, parseTime(p.Timestamp), p.Reason); err != nil {
			log.Printf("[ocpp] %s: stop: %v", c.ChargePointID, err)
		}
		log.Printf("[ocpp] %s: transaction %d stopped (%s)", c.ChargePointID, p.TransactionID, p.Reason)
		return map[string]any{"idTagInfo": map[string]any{"status": "Accepted"}}, "", ""
	case "DataTransfer":
		return map[string]any{"status": "UnknownVendorId"}, "", ""
	case "FirmwareStatusNotification", "DiagnosticsStatusNotification":
		return map[string]any{}, "", ""
	}
	return nil, "NotImplemented", action + " is not supported"
}

func tagStatus(ok bool) string {
	if ok {
		return "Accepted"
	}
	return "Invalid"
}

// maskTag keeps RFID numbers out of logs.
func maskTag(t string) string {
	if len(t) <= 4 {
		return "****"
	}
	return t[:2] + strings.Repeat("*", len(t)-4) + t[len(t)-2:]
}

// meters: every meter value goes to ingest (the parser decodes it into the meters' sensor types) and,
// within a transaction, moves the session's progress (energy register, active power).
func (s *CSMS) meters(ctx context.Context, c Charger, connector int, tx *int, values []meterValue) {
	for _, mv := range values {
		at := parseTime(mv.Timestamp)
		s.forward(c, connector, tx, mv, at)
		if tx == nil {
			continue
		}
		var energy, power *float64
		for _, sv := range mv.SampledValue {
			if sv.Format == "SignedData" || sv.Phase != "" {
				continue
			}
			var v float64
			if _, err := fmt.Sscanf(strings.TrimSpace(sv.Value), "%g", &v); err != nil {
				continue
			}
			unit := strings.ToLower(sv.Unit)
			switch sv.Measurand {
			case "", "Energy.Active.Import.Register":
				if unit == "kwh" {
					v *= 1000
				}
				energy = &v
			case "Power.Active.Import":
				if unit == "kw" {
					v *= 1000
				}
				power = &v
			}
		}
		if energy != nil || power != nil {
			if err := s.Store.Meter(ctx, c.ID, *tx, energy, power, at); err != nil {
				log.Printf("[ocpp] %s: meter: %v", c.ChargePointID, err)
			}
		}
	}
}

func token(uuid string) string { return strings.ReplaceAll(strings.ToLower(uuid), "-", "") }

func (s *CSMS) forward(c Charger, connector int, tx *int, mv meterValue, at time.Time) {
	if s.JS == nil {
		return
	}
	raw, err := json.Marshal(map[string]any{"connectorId": connector, "transactionId": tx, "meterValue": mv})
	if err != nil {
		return
	}
	org, device := token(c.OrgID), token(c.DeviceID)
	h := sha256.Sum256(append([]byte(device+"|"+at.Format(time.RFC3339Nano)+"|"), raw...))
	env := proto.IngestEnvelope{EventID: device + "-" + hex.EncodeToString(h[:])[:16], Org: org, Device: device, Provider: "ocpp", Port: uint64(max(connector, 0)), Raw: raw, Timestamp: at}
	body, err := json.Marshal(env)
	if err != nil {
		return
	}
	if _, err := s.JS.PublishAsync("ingest."+org+"."+device, body, jetstream.WithMsgID(env.EventID)); err != nil {
		log.Printf("[ocpp] %s: ingest: %v", c.ChargePointID, err)
	}
}

// configure: after a boot, ask for the readings zc8 wants, at its interval. Refusals are logged only.
func (s *CSMS) configure(cn *conn) {
	if cn.v201 {
		s.configure201(cn)
		return
	}
	for _, kv := range [][2]string{{"MeterValuesSampledData", s.Measurands}, {"MeterValueSampleInterval", fmt.Sprint(s.MeterInterval)}} {
		if kv[1] == "" || kv[1] == "0" {
			continue
		}
		res, err := cn.call("ChangeConfiguration", map[string]any{"key": kv[0], "value": kv[1]}, 30*time.Second)
		if err != nil {
			log.Printf("[ocpp] %s: ChangeConfiguration %s: %v", cn.c.ChargePointID, kv[0], err)
			continue
		}
		var r struct {
			Status string `json:"status"`
		}
		_ = json.Unmarshal(res, &r)
		if r.Status != "Accepted" {
			log.Printf("[ocpp] %s: ChangeConfiguration %s -> %s", cn.c.ChargePointID, kv[0], r.Status)
		}
	}
}

// command: one apps/api request {action, payload} -> the charger -> {ok, payload} or {ok:false, error}.
func (s *CSMS) command(cn *conn, m *nats.Msg) {
	var req struct {
		Action  string          `json:"action"`
		Payload json.RawMessage `json:"payload"`
	}
	answer := func(v map[string]any) {
		b, _ := json.Marshal(v)
		_ = m.Respond(b)
	}
	if err := json.Unmarshal(m.Data, &req); err != nil || !allowedCommands[req.Action] {
		mCommands.Inc(req.Action, "refused")
		answer(map[string]any{"ok": false, "error": "unknown command"})
		return
	}
	payload := req.Payload
	if len(payload) == 0 {
		payload = json.RawMessage("{}")
	}
	action := req.Action
	var send any = payload
	if cn.v201 {
		// apps/api speaks one vocabulary (1.6 names); a 2.0.1 charger gets its own messages.
		a, p, err := s.translate201(cn, req.Action, payload)
		if err != nil {
			mCommands.Inc(req.Action, "refused")
			answer(map[string]any{"ok": false, "error": err.Error()})
			return
		}
		action, send = a, p
	}
	res, err := cn.call(action, send, 30*time.Second)
	if err != nil {
		mCommands.Inc(req.Action, "error")
		answer(map[string]any{"ok": false, "error": err.Error()})
		return
	}
	mCommands.Inc(req.Action, "ok")
	answer(map[string]any{"ok": true, "payload": res})
}
