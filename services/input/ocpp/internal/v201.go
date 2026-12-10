package internal

// OCPP 2.0.1 (DECISIONS.md D60): the same CSMS behaviour as 1.6 with 2.0.1's messages --
//
//	BootNotification {chargingStation{vendorName, model, serialNumber, firmwareVersion}, reason}
//	StatusNotification {evseId, connectorId, connectorStatus}  -> ev.connectors (connector = EVSE id)
//	Authorize {idToken{idToken, type}}                         -> idTokenInfo
//	TransactionEvent Started | Updated | Ended                 -> ev.sessions (the charger's string
//	                                                              transaction id in ocpp_tx; ours stays an int)
//	MeterValues {evseId, meterValue[]}
//
// 2.0.1 meter values (numeric value, unitOfMeasure{unit, multiplier}) are normalised to the 1.6 shape
// before they go to ingest, so the parser's one OCPP decoder reads both. Commands from apps/api keep
// their 1.6 names and are translated here (translate201).

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math"
	"math/rand/v2"
	"strings"
	"time"
)

type idToken201 struct {
	IDToken string `json:"idToken"`
	Type    string `json:"type"`
}

type sampled201 struct {
	Value         float64 `json:"value"`
	Measurand     string  `json:"measurand"`
	Phase         string  `json:"phase"`
	Context       string  `json:"context"`
	Location      string  `json:"location"`
	UnitOfMeasure *struct {
		Unit       string `json:"unit"`
		Multiplier int    `json:"multiplier"`
	} `json:"unitOfMeasure"`
	SignedMeterValue json.RawMessage `json:"signedMeterValue"`
}

type meterValue201 struct {
	Timestamp    string       `json:"timestamp"`
	SampledValue []sampled201 `json:"sampledValue"`
}

// to16: one 2.0.1 meter value as 1.6 sampled values (value as text, the multiplier applied).
func to16(mv meterValue201) meterValue {
	out := meterValue{Timestamp: mv.Timestamp}
	for _, sv := range mv.SampledValue {
		unit := ""
		v := sv.Value
		if sv.UnitOfMeasure != nil {
			unit = sv.UnitOfMeasure.Unit
			if sv.UnitOfMeasure.Multiplier != 0 {
				v *= math.Pow10(sv.UnitOfMeasure.Multiplier)
			}
		}
		f := ""
		if len(sv.SignedMeterValue) > 0 {
			f = "SignedData"
		}
		out.SampledValue = append(out.SampledValue, sampledValue{Value: fmt.Sprintf("%g", v), Measurand: sv.Measurand, Unit: unit, Phase: sv.Phase, Context: sv.Context, Location: sv.Location, Format: f})
	}
	return out
}

func tokenStatus(ok bool) map[string]any {
	return map[string]any{"status": tagStatus(ok)}
}

func (s *CSMS) dispatch201(cn *conn, action string, raw json.RawMessage) (any, string, string) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	c := cn.c
	switch action {
	case "BootNotification":
		var p struct {
			Station struct {
				Vendor   string `json:"vendorName"`
				Model    string `json:"model"`
				Serial   string `json:"serialNumber"`
				Firmware string `json:"firmwareVersion"`
			} `json:"chargingStation"`
		}
		if json.Unmarshal(raw, &p) != nil {
			return nil, "FormationViolation", "bad BootNotification"
		}
		if err := s.Store.Boot(ctx, c.ID, p.Station.Vendor, p.Station.Model, p.Station.Serial, p.Station.Firmware); err != nil {
			log.Printf("[ocpp] %s: boot: %v", c.ChargePointID, err)
		}
		log.Printf("[ocpp] %s boot (2.0.1): %s %s fw %s", c.ChargePointID, p.Station.Vendor, p.Station.Model, p.Station.Firmware)
		go s.configure(cn)
		return map[string]any{"status": "Accepted", "currentTime": now(), "interval": s.Heartbeat}, "", ""
	case "Heartbeat":
		_ = s.Store.Seen(ctx, c.ID)
		return map[string]any{"currentTime": now()}, "", ""
	case "StatusNotification":
		var p struct {
			EvseID int    `json:"evseId"`
			Status string `json:"connectorStatus"`
		}
		if json.Unmarshal(raw, &p) != nil || p.Status == "" {
			return nil, "FormationViolation", "bad StatusNotification"
		}
		// 2.0.1 statuses (Available, Occupied, Reserved, Unavailable, Faulted); Occupied reads as Preparing
		// until a transaction says it's charging.
		status := p.Status
		if status == "Occupied" {
			status = "Preparing"
		}
		if err := s.Store.Status(ctx, c, p.EvseID, status, "", ""); err != nil {
			log.Printf("[ocpp] %s: status: %v", c.ChargePointID, err)
		}
		_ = s.Store.Seen(ctx, c.ID)
		return map[string]any{}, "", ""
	case "Authorize":
		var p struct {
			IDToken idToken201 `json:"idToken"`
		}
		_ = json.Unmarshal(raw, &p)
		ok, _, _ := s.Store.TagAccepted(ctx, c.OrgID, p.IDToken.IDToken)
		return map[string]any{"idTokenInfo": tokenStatus(ok)}, "", ""
	case "TransactionEvent":
		return s.transactionEvent(ctx, cn, raw)
	case "MeterValues":
		var p struct {
			EvseID     int             `json:"evseId"`
			MeterValue []meterValue201 `json:"meterValue"`
		}
		if json.Unmarshal(raw, &p) != nil {
			return nil, "FormationViolation", "bad MeterValues"
		}
		mv := make([]meterValue, 0, len(p.MeterValue))
		for _, m := range p.MeterValue {
			mv = append(mv, to16(m))
		}
		s.meters(ctx, c, p.EvseID, nil, mv)
		return map[string]any{}, "", ""
	case "NotifyEvent", "NotifyReport", "SecurityEventNotification", "LogStatusNotification", "FirmwareStatusNotification", "NotifyMonitoringReport", "NotifyChargingLimit", "ReportChargingProfiles":
		return map[string]any{}, "", ""
	case "DataTransfer":
		return map[string]any{"status": "UnknownVendorId"}, "", ""
	}
	return nil, "NotImplemented", action + " is not supported"
}

func (s *CSMS) transactionEvent(ctx context.Context, cn *conn, raw json.RawMessage) (any, string, string) {
	c := cn.c
	var p struct {
		EventType string `json:"eventType"`
		Timestamp string `json:"timestamp"`
		Info      struct {
			TransactionID string `json:"transactionId"`
			ChargingState string `json:"chargingState"`
			StoppedReason string `json:"stoppedReason"`
		} `json:"transactionInfo"`
		IDToken *idToken201 `json:"idToken"`
		Evse    *struct {
			ID          int `json:"id"`
			ConnectorID int `json:"connectorId"`
		} `json:"evse"`
		MeterValue []meterValue201 `json:"meterValue"`
	}
	if json.Unmarshal(raw, &p) != nil || p.Info.TransactionID == "" {
		return nil, "FormationViolation", "bad TransactionEvent"
	}
	at := parseTime(p.Timestamp)
	evse := 1
	if p.Evse != nil && p.Evse.ID > 0 {
		evse = p.Evse.ID
	}
	mv := make([]meterValue, 0, len(p.MeterValue))
	for _, m := range p.MeterValue {
		mv = append(mv, to16(m))
	}
	var tagOK bool
	var user *string
	tag := ""
	if p.IDToken != nil && p.IDToken.IDToken != "" {
		tag = p.IDToken.IDToken
		var err error
		tagOK, user, err = s.Store.TagAccepted(ctx, c.OrgID, tag)
		if err != nil {
			return nil, "InternalError", "tag lookup failed"
		}
	}
	tx, err := s.Store.TxByOcpp(ctx, c.ID, p.Info.TransactionID)
	if err != nil {
		return nil, "InternalError", "lookup failed"
	}
	if tx == 0 {
		// First event of this transaction (Started, or an Updated/Ended we never saw start): open it.
		start := 0.0
		if e := energyWh(mv); e != nil {
			start = *e
		}
		tx, err = s.Store.StartSession(ctx, c, evse, tag, user, tag == "" || tagOK, start, at, p.Info.TransactionID)
		if err != nil {
			log.Printf("[ocpp] %s: start: %v", c.ChargePointID, err)
			return nil, "InternalError", "could not record the transaction"
		}
		log.Printf("[ocpp] %s EVSE %d: transaction %d (%s) started", c.ChargePointID, evse, tx, p.Info.TransactionID)
	} else if tag != "" {
		_ = s.Store.SetTag(ctx, c.ID, tx, tag, user, tagOK)
	}
	if len(mv) > 0 {
		s.meters(ctx, c, evse, &tx, mv)
	}
	if p.Info.ChargingState == "Charging" {
		_ = s.Store.Status(ctx, c, evse, "Charging", "", "")
	}
	if p.EventType == "Ended" {
		stop, err := s.Store.LastMeter(ctx, c.ID, tx)
		if e := energyWh(mv); e != nil {
			stop, err = *e, nil
		}
		if err == nil {
			_ = s.Store.StopSession(ctx, c.ID, tx, stop, at, p.Info.StoppedReason)
		}
		log.Printf("[ocpp] %s: transaction %d ended (%s)", c.ChargePointID, tx, p.Info.StoppedReason)
	}
	if tag != "" {
		return map[string]any{"idTokenInfo": tokenStatus(tagOK)}, "", ""
	}
	return map[string]any{}, "", ""
}

// energyWh: the last energy register (Wh) among these meter values, if any.
func energyWh(values []meterValue) *float64 {
	var out *float64
	for _, mv := range values {
		for _, sv := range mv.SampledValue {
			if sv.Phase != "" || sv.Format == "SignedData" || (sv.Measurand != "" && sv.Measurand != "Energy.Active.Import.Register") {
				continue
			}
			var v float64
			if _, err := fmt.Sscanf(strings.TrimSpace(sv.Value), "%g", &v); err != nil {
				continue
			}
			if strings.EqualFold(sv.Unit, "kWh") {
				v *= 1000
			}
			out = &v
		}
	}
	return out
}

// translate201: a 1.6-named command from apps/api as the 2.0.1 message.
func (s *CSMS) translate201(cn *conn, action string, raw json.RawMessage) (string, any, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	var p map[string]any
	_ = json.Unmarshal(raw, &p)
	num := func(k string) int {
		if v, ok := p[k].(float64); ok {
			return int(v)
		}
		return 0
	}
	ocppTx := func() (string, error) {
		id, err := s.Store.OcppByTx(ctx, cn.c.ID, num("transactionId"))
		if err == nil && id == "" {
			err = errors.New("unknown transaction")
		}
		return id, err
	}
	switch action {
	case "RemoteStartTransaction":
		tag, _ := p["idTag"].(string)
		return "RequestStartTransaction", map[string]any{"evseId": max(num("connectorId"), 1), "remoteStartId": rand.IntN(1 << 30), "idToken": map[string]any{"idToken": tag, "type": "Central"}}, nil
	case "RemoteStopTransaction":
		id, err := ocppTx()
		return "RequestStopTransaction", map[string]any{"transactionId": id}, err
	case "Reset":
		kind := "OnIdle"
		if p["type"] == "Hard" {
			kind = "Immediate"
		}
		return "Reset", map[string]any{"type": kind}, nil
	case "UnlockConnector":
		return "UnlockConnector", map[string]any{"evseId": max(num("connectorId"), 1), "connectorId": 1}, nil
	case "TriggerMessage":
		return "TriggerMessage", p, nil
	case "ChangeAvailability":
		status := "Operative"
		if p["type"] == "Inoperative" {
			status = "Inoperative"
		}
		out := map[string]any{"operationalStatus": status}
		if n := num("connectorId"); n > 0 {
			out["evse"] = map[string]any{"id": n}
		}
		return "ChangeAvailability", out, nil
	case "SetChargingProfile":
		prof, _ := p["csChargingProfiles"].(map[string]any)
		sched, _ := prof["chargingSchedule"].(map[string]any)
		txNum := 0
		if v, ok := prof["transactionId"].(float64); ok {
			txNum = int(v)
		}
		id, err := s.Store.OcppByTx(ctx, cn.c.ID, txNum)
		if err == nil && id == "" {
			err = errors.New("unknown transaction")
		}
		periods, _ := sched["chargingSchedulePeriod"].([]any)
		if n, ok := sched["numberPhases"].(float64); ok {
			for _, x := range periods {
				if m, ok := x.(map[string]any); ok {
					m["numberPhases"] = int(n)
				}
			}
		}
		return "SetChargingProfile", map[string]any{
			"evseId": max(num("connectorId"), 1),
			"chargingProfile": map[string]any{
				"id": prof["chargingProfileId"], "stackLevel": prof["stackLevel"], "chargingProfilePurpose": "TxProfile", "chargingProfileKind": "Relative", "transactionId": id,
				"chargingSchedule": []any{map[string]any{"id": 1, "chargingRateUnit": sched["chargingRateUnit"], "chargingSchedulePeriod": periods}},
			},
		}, err
	case "ClearChargingProfile":
		return "ClearChargingProfile", map[string]any{"chargingProfileId": p["id"]}, nil
	}
	return "", nil, fmt.Errorf("%s isn't available on an OCPP 2.0.1 charger", action)
}

// configure201: the readings zc8 wants during a transaction, and how often (SampledDataCtrlr).
func (s *CSMS) configure201(cn *conn) {
	data := []map[string]any{}
	if s.Measurands != "" {
		data = append(data, map[string]any{"component": map[string]any{"name": "SampledDataCtrlr"}, "variable": map[string]any{"name": "TxUpdatedMeasurands"}, "attributeValue": s.Measurands})
	}
	if s.MeterInterval > 0 {
		data = append(data, map[string]any{"component": map[string]any{"name": "SampledDataCtrlr"}, "variable": map[string]any{"name": "TxUpdatedInterval"}, "attributeValue": fmt.Sprint(s.MeterInterval)})
	}
	if len(data) == 0 {
		return
	}
	if _, err := cn.call("SetVariables", map[string]any{"setVariableData": data}, 30*time.Second); err != nil {
		log.Printf("[ocpp] %s: SetVariables: %v", cn.c.ChargePointID, err)
	}
}
