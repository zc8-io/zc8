// device-sim publishes synthetic IngestEnvelope messages to ingest.{org}.{device}, standing in
// for an ESP32 device for local testing and load generation (apps/docs/src/content/docs/engineering/nats-design.md §6, §10
// phases 3 and 7). It logs in exactly as a real device does: the sentinel JWT (NATS_CREDS)
// plus an auth_token of zd1_{device}_{secret}, resolved by the nats-auth callout -- not a
// service-creds shortcut. Phase 3/4 used the "adapters" creds instead, when nats-auth wasn't
// yet a standing service; Phase 7 needed the real device login anyway (only the "device" role
// can subscribe cmd.{org}.{device} for --reply-commands below), so this switched over for
// every mode at once -- see apps/docs/src/content/docs/engineering/nats-changes.md.
package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/signal"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/nats-io/nats.go"

	infranats "github.com/zc8-io/zc8/packages/go-infra/nats"
	proto "github.com/zc8-io/zc8/packages/go-proto"
)

// ws101Payload is the exact wire format packages/go-parse/devices/milesight/ws101_test.go
// uses: battery 90%, press_type single. A real device-sim would carry each simulated device's
// own vendor payload; this fixed frame is enough to exercise decode-once/dedup/gap-tracking
// deterministically without needing a payload generator per device model.
var ws101Payload = []byte{0x01, 0x75, 0x5A, 0xFF, 0x2E, 0x01}

func main() {
	org := flag.String("org", "", "org id (32 lowercase hex, no dashes)")
	device := flag.String("device", "", "device id (32 lowercase hex, no dashes)")
	rate := flag.Float64("rate", 1, "messages per second")
	count := flag.Int("count", 0, "number of messages to send (0 = infinite)")
	startSeq := flag.Uint64("start-seq", 1, "first sequence number")
	dropList := flag.String("drop", "", "comma-separated sequence numbers to skip (simulates lost messages)")
	upload := flag.Bool("upload", false, "after the run, upload every dropped sequence as a backfill chunk (apps/docs/src/content/docs/engineering/nats-design.md §7)")
	uploadURL := flag.String("upload-url", "http://localhost:8081/api/ingest/upload", "services/input/upload endpoint")
	gapsURL := flag.String("gaps-url", "", "with --upload: ask apps/api which sequences are missing (e.g. http://localhost:3333/api/devices/{device}/gaps) instead of trusting the local drop list (apps/docs/src/content/docs/engineering/decisions.md D14)")
	deviceSecret := flag.String("device-secret", "", "device secret for the zd1_ bearer token (required)")
	sentinelCreds := flag.String("sentinel-creds", "", "sentinel.creds path (defaults to $NATS_CREDS, same as every other service -- apps/docs/src/content/docs/engineering/nats-design.md §4)")
	replyCommands := flag.Bool("reply-commands", false, "subscribe cmd.{org}.{device} and auto-ack every command (apps/docs/src/content/docs/engineering/nats-design.md §6 step 5)")
	flag.Parse()

	if *org == "" || *device == "" {
		log.Fatal("--org and --device are required")
	}
	if *deviceSecret == "" {
		log.Fatal("--device-secret is required (device-sim logs in as a real device, not a service creds shortcut)")
	}
	drop := parseDropList(*dropList)

	creds := *sentinelCreds
	if creds == "" {
		creds = os.Getenv("NATS_CREDS")
	}
	cfg := infranats.ConfigFromEnv()
	cfg.Creds = creds
	token := fmt.Sprintf("zd1_%s_%s", *device, *deviceSecret)
	nc, err := infranats.Connect(cfg, "device-sim", *device, nats.Token(token))
	if err != nil {
		log.Fatalf("nats connect: %v", err)
	}
	defer nc.Close()

	if *replyCommands {
		sub, err := nc.Subscribe(fmt.Sprintf("cmd.%s.%s", *org, *device), replyCommand)
		if err != nil {
			log.Fatalf("subscribe cmd.%s.%s: %v", *org, *device, err)
		}
		defer sub.Unsubscribe()
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	interval := time.Duration(float64(time.Second) / *rate)
	ticker := time.NewTicker(interval)
	defer ticker.Stop()

	sent := 0
	var dropped []uint64
	for seq := *startSeq; *count == 0 || sent < *count; seq++ {
		select {
		case <-ctx.Done():
			log.Printf("device-sim: stopped after %d messages", sent)
			return
		case <-ticker.C:
		}
		if drop[seq] {
			log.Printf("device-sim: dropping seq %d", seq)
			dropped = append(dropped, seq)
			continue
		}
		if err := publish(nc, *org, *device, seq); err != nil {
			log.Printf("device-sim: publish seq %d failed: %v", seq, err)
			continue
		}
		sent++
	}
	log.Printf("device-sim: sent %d messages", sent)

	if *upload && *gapsURL != "" {
		// What the platform actually saw missing (KV GAPS via apps/api), not what we think we
		// dropped: the parser needs a moment to process the tail of the run first.
		time.Sleep(3 * time.Second)
		missing, err := fetchGaps(strings.ReplaceAll(*gapsURL, "{device}", *device), *device, *deviceSecret)
		if err != nil {
			log.Fatalf("device-sim: gaps: %v", err)
		}
		log.Printf("device-sim: api reports %d missing sequence(s) (local drop list had %d)", len(missing), len(dropped))
		dropped = missing
	}
	if *upload && len(dropped) > 0 {
		if err := uploadDropped(*uploadURL, *device, *deviceSecret, dropped); err != nil {
			log.Fatalf("device-sim: upload failed: %v", err)
		}
	}
}

func publish(nc *nats.Conn, org, device string, seq uint64) error {
	env := proto.IngestEnvelope{
		EventID:   randomEventID(),
		Org:       org,
		Device:    device,
		Provider:  "device-sim",
		Seq:       seq,
		Raw:       ws101Payload,
		Timestamp: time.Now(),
	}
	raw, err := json.Marshal(env)
	if err != nil {
		return fmt.Errorf("marshal envelope: %w", err)
	}
	msg := nats.NewMsg(fmt.Sprintf("ingest.%s.%s", org, device))
	msg.Data = raw
	msg.Header.Set("Nats-Msg-Id", fmt.Sprintf("%s-%d", device, seq))
	return nc.PublishMsg(msg)
}

// uploadDropped sends every dropped seq as one chunk (apps/docs/src/content/docs/engineering/nats-design.md §7's "one request
// per file chunk"), using the real device bearer-token path -- unlike the live publish loop
// above, services/input/upload independently verifies this token (same rule as the callout),
// so there's no shortcut here the way there is for the service-creds-based live publish.
func uploadDropped(uploadURL, device, secret string, dropped []uint64) error {
	sort.Slice(dropped, func(i, j int) bool { return dropped[i] < dropped[j] })
	firstSeq, lastSeq := dropped[0], dropped[len(dropped)-1]

	type chunkRecord struct {
		Seq uint64 `json:"seq"`
		Raw []byte `json:"raw"`
	}
	records := make([]chunkRecord, len(dropped))
	for i, seq := range dropped {
		records[i] = chunkRecord{Seq: seq, Raw: ws101Payload}
	}
	body, err := json.Marshal(records)
	if err != nil {
		return fmt.Errorf("marshal chunk: %w", err)
	}

	req, err := http.NewRequest(http.MethodPost, uploadURL, bytes.NewReader(body))
	if err != nil {
		return fmt.Errorf("build request: %w", err)
	}
	req.Header.Set("Authorization", fmt.Sprintf("Bearer zd1_%s_%s", device, secret))
	req.Header.Set("Idempotency-Key", fmt.Sprintf("%s-%d-%d", device, firstSeq, lastSeq))

	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return fmt.Errorf("upload request: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusCreated && resp.StatusCode != http.StatusOK {
		return fmt.Errorf("upload returned %s", resp.Status)
	}
	log.Printf("device-sim: uploaded %d dropped record(s) [%d-%d], server responded %s", len(dropped), firstSeq, lastSeq, resp.Status)
	return nil
}

// replyCommand is §6 step 5: "On cmd…: execute, publish CommandAck to the message's reply
// subject." There's nothing to actually execute in a simulator, so this always acks OK.
func replyCommand(msg *nats.Msg) {
	var env proto.CommandEnvelope
	if err := json.Unmarshal(msg.Data, &env); err != nil {
		log.Printf("device-sim: dropping malformed command: %v", err)
		return
	}
	ack := proto.CommandAck{CommandID: env.CommandID, OK: true, AckedAt: time.Now()}
	raw, err := json.Marshal(ack)
	if err != nil {
		log.Printf("device-sim: marshal CommandAck for %s: %v", env.CommandID, err)
		return
	}
	if err := msg.Respond(raw); err != nil {
		log.Printf("device-sim: respond to command %s: %v", env.CommandID, err)
		return
	}
	log.Printf("device-sim: acked command %s (%s)", env.CommandID, env.Name)
}

func parseDropList(s string) map[uint64]bool {
	drop := map[uint64]bool{}
	if strings.TrimSpace(s) == "" {
		return drop
	}
	for _, part := range strings.Split(s, ",") {
		n, err := strconv.ParseUint(strings.TrimSpace(part), 10, 64)
		if err != nil {
			log.Fatalf("invalid --drop value %q: %v", part, err)
		}
		drop[n] = true
	}
	return drop
}

func randomEventID() string {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

// fetchGaps asks apps/api for this device's missing sequence ranges and expands them.
func fetchGaps(url, device, secret string) ([]uint64, error) {
	req, err := http.NewRequest(http.MethodGet, url, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer zd1_"+device+"_"+secret)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("%s: %s", url, resp.Status)
	}
	var state struct {
		Gaps [][2]uint64 `json:"gaps"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&state); err != nil {
		return nil, err
	}
	var seqs []uint64
	for _, g := range state.Gaps {
		for s := g[0]; s <= g[1] && len(seqs) < 100000; s++ {
			seqs = append(seqs, s)
		}
	}
	return seqs, nil
}
