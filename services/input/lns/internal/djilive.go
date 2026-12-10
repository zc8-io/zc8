package internal

// Live video for DJI aircraft (DECISIONS.md D54, phase 2). apps/api never speaks the DJI protocol:
//
//	thing.product.{rc}.state          Pilot 2's live_capacity (its video sources) and live_status
//	thing.product.{rc}.osd            (live_status may also ride here)    -> drones.aircraft
//	dji.cmd.{aircraft, 32 hex}        from apps/api: {method, videoId, data} -> thing.product.{rc}.services
//	thing.product.{rc}.services_reply Pilot 2's answer (result 0 = done)   -> drones.aircraft.live_command
//
// The command's tid is stored with it, so whichever bridge instance gets the reply records it; a
// command with no answer after CommandTimeout is marked failed by housekeeping.

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"log"
	"strings"
	"time"

	"github.com/nats-io/nats.go"
)

const CommandTimeout = 15 * time.Second

// Methods apps/api may send (live video only; payload/flight control is not offered, D54).
var liveMethods = map[string]bool{"live_start_push": true, "live_stop_push": true, "live_set_quality": true, "live_lens_change": true}

type liveState struct {
	LiveCapacity json.RawMessage `json:"live_capacity"`
	LiveStatus   json.RawMessage `json:"live_status"`
}

// onRCState stores live_capacity / live_status reported by the controller (state or osd topic).
func (b *DJIBridge) onRCState(sn string, data json.RawMessage) {
	a, ok := b.lookup(sn)
	if !ok || !strings.EqualFold(sn, a.RCSN) {
		return
	}
	var st liveState
	if json.Unmarshal(data, &st) != nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if len(st.LiveCapacity) > 0 && string(st.LiveCapacity) != "null" {
		if _, err := b.Pool.Exec(ctx, `update drones.aircraft set live_capacity = $2::jsonb where id = $1`, a.ID, string(st.LiveCapacity)); err != nil {
			log.Printf("[dji] %s live_capacity: %v", a.Name, err)
		}
	}
	if len(st.LiveStatus) > 0 && string(st.LiveStatus) != "null" {
		if _, err := b.Pool.Exec(ctx, `update drones.aircraft set live_status = $2::jsonb where id = $1 and live_status is distinct from $2::jsonb`, a.ID, string(st.LiveStatus)); err != nil {
			log.Printf("[dji] %s live_status: %v", a.Name, err)
		}
	}
}

func (b *DJIBridge) onState(m *nats.Msg, sn string) {
	var in djiMsg
	if json.Unmarshal(m.Data, &in) != nil {
		return
	}
	b.onRCState(sn, in.Data)
}

type liveCommand struct {
	Method  string          `json:"method"`
	VideoID string          `json:"videoId"`
	Data    json.RawMessage `json:"data"`
}

// onCommand relays one live command from apps/api to the aircraft's controller.
func (b *DJIBridge) onCommand(m *nats.Msg, idHex string) {
	var cmd liveCommand
	if json.Unmarshal(m.Data, &cmd) != nil || !liveMethods[cmd.Method] || len(idHex) != 32 {
		log.Printf("[dji] ignored command on %s", m.Subject)
		return
	}
	id := fmt.Sprintf("%s-%s-%s-%s-%s", idHex[0:8], idHex[8:12], idHex[12:16], idHex[16:20], idHex[20:])
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	var rc, name string
	if err := b.Pool.QueryRow(ctx, `select coalesce(rc_sn, ''), name from drones.aircraft where id = $1`, id).Scan(&rc, &name); err != nil || rc == "" {
		log.Printf("[dji] command for unknown/unpaired aircraft %s", id)
		return
	}
	tid := newTid()
	out, _ := json.Marshal(map[string]any{"tid": tid, "bid": newTid(), "timestamp": time.Now().UnixMilli(), "method": cmd.Method, "data": cmd.Data})
	state, _ := json.Marshal(map[string]any{"method": cmd.Method, "videoId": cmd.VideoID, "tid": tid, "at": time.Now().UTC().Format(time.RFC3339), "result": nil, "error": nil, "answeredAt": nil})
	if _, err := b.Pool.Exec(ctx, `update drones.aircraft set live_command = $2::jsonb where id = $1`, id, string(state)); err != nil {
		log.Printf("[dji] %s command state: %v", name, err)
	}
	if err := b.NC.Publish("thing.product."+strings.ToUpper(rc)+".services", out); err != nil {
		log.Printf("[dji] %s %s: %v", name, cmd.Method, err)
		return
	}
	log.Printf("[dji] %s: %s sent", name, cmd.Method)
}

func (b *DJIBridge) onServicesReply(m *nats.Msg, sn string) {
	var in djiMsg
	if json.Unmarshal(m.Data, &in) != nil || in.Tid == "" {
		return
	}
	var r struct {
		Result *int `json:"result"`
	}
	_ = json.Unmarshal(in.Data, &r)
	result := -1
	if r.Result != nil {
		result = *r.Result
	}
	errText := any(nil)
	if result != 0 {
		errText = fmt.Sprintf("DJI Pilot 2 refused %s (error %d)", in.Method, result)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_, _ = b.Pool.Exec(ctx, `update drones.aircraft
		set live_command = live_command || jsonb_build_object('result', $2::int, 'error', $3::text, 'answeredAt', to_jsonb(now())),
		    -- a confirmed stop: nothing streams any more, even if Pilot 2's next live_status is late
		    live_status = case when $4 = 'live_stop_push' and $2::int = 0 then '[]'::jsonb else live_status end
		where live_command->>'tid' = $1`, in.Tid, result, errText, in.Method)
}

// expireCommands marks unanswered live commands as failed (from housekeeping).
func (b *DJIBridge) expireCommands() {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_, _ = b.Pool.Exec(ctx, `update drones.aircraft
		set live_command = live_command || jsonb_build_object('result', -1, 'error', 'no answer from DJI Pilot 2 (is it open, with the aircraft connected and the camera view on?)', 'answeredAt', to_jsonb(now()))
		where live_command is not null and live_command->'answeredAt' = 'null'::jsonb and (live_command->>'at')::timestamptz < now() - $1::interval`, fmt.Sprintf("%d seconds", int(CommandTimeout.Seconds())))
}

func newTid() string {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:])
}
