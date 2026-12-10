// Go port of infra/nats/reference/test_grants.py, run against the real local compose cluster
// (nats-1/2/3 on :4222/:4232/:4242 -- same port numbering the Python original uses). Spawns 2
// real nats-auth binaries (queue group, so logins are actually shared, not a fake), connects
// with real service creds extracted from the nats-keys volume (.testdata/keys, gitignored), and
// exercises the same identity/permission matrix: device, member, orgadmin, public, INGEST
// storing a plain device publish, adapters' ack+dedup+denials, the parser consumer, command
// TTL/dedup, and an over-granting callout being capped by the scoped signing keys regardless.
//
// Stop the compose-deployed nats-auth-0/nats-auth-1 containers before running this (`docker
// compose stop nats-auth-0 nats-auth-1`): they share the exact same "auth-callout" queue
// group this test's own spawned processes use, so some fraction of this test's logins would
// otherwise get load-balanced to the persistent containers' STUB_IDENTITIES (a different,
// unrelated devices.json), which don't recognize this test's freshly-generated fixture
// org/device/users and reject them -- found the hard way once Phase 7 made nats-auth a
// standing service. See apps/docs/src/content/docs/engineering/nats-changes.md.
package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/nats-io/nats.go"
)

const (
	// 127.0.0.1, not localhost: on macOS, localhost resolves to both 127.0.0.1 and ::1, and the
	// IPv6 path to a Docker-forwarded port can hang instead of failing fast, which previously
	// manifested as the whole test suite stalling past its timeout on an unrelated subtest.
	url0 = "nats://127.0.0.1:4222"
	url1 = "nats://127.0.0.1:4232"
	url2 = "nats://127.0.0.1:4242"
)

func keysDir(t *testing.T) string {
	t.Helper()
	dir, err := filepath.Abs(".testdata/keys")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(dir); err != nil {
		t.Skipf(".testdata/keys not found (%v) -- extract it from the nats-keys volume first, see grants_test.go's header", err)
	}
	return dir
}

func credsPath(t *testing.T, name string) string {
	return filepath.Join(keysDir(t), name+".creds")
}

func hexID() string {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

// ===== Fake Better Auth (EdDSA JWT) + identity stubs, written fresh per test run =====

type testFixture struct {
	dir        string
	privKey    ed25519.PrivateKey
	orgA, orgB string
	teamA1     string
	teamA2     string
	teamB1     string
	devA, devB string
	dash1      string
	dash2      string
	secretA    string
	share1     string
}

func newTestFixture(t *testing.T) *testFixture {
	t.Helper()
	dir := t.TempDir()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.MarshalPKIXPublicKey(pub)
	if err != nil {
		t.Fatal(err)
	}
	pemBytes := pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der})
	if err := os.WriteFile(filepath.Join(dir, "ba.pub.pem"), pemBytes, 0o600); err != nil {
		t.Fatal(err)
	}

	f := &testFixture{
		dir: dir, privKey: priv,
		orgA: hexID(), orgB: hexID(),
		teamA1: hexID(), teamA2: hexID(), teamB1: hexID(),
		devA: hexID(), devB: hexID(),
		dash1: hexID(), dash2: hexID(),
		secretA: "s3cr3t-" + hexID(),
		share1:  hexID() + hexID(),
	}

	digest := sha256Hex(f.secretA)
	identities := map[string]any{
		"devices": map[string]any{
			f.devA: map[string]any{"org": f.orgA, "active": true, "secret_sha256": digest},
			f.devB: map[string]any{"org": f.orgB, "active": false, "secret_sha256": sha256Hex("x")},
		},
		"shares": map[string]any{f.share1: f.dash1},
		"memberships": map[string]any{
			"alice": map[string]any{f.orgA: map[string]any{"role": "member", "teams": []string{f.teamA1}}},
			"carol": map[string]any{f.orgA: map[string]any{"role": "member", "teams": []string{f.teamA1, f.teamA2}}},
			"dave":  map[string]any{f.orgA: map[string]any{"role": "member", "teams": []string{}}},
			"bob":   map[string]any{f.orgA: map[string]any{"role": "admin", "teams": []string{}}},
		},
	}
	raw, _ := json.Marshal(identities)
	if err := os.WriteFile(filepath.Join(dir, "identities.json"), raw, 0o600); err != nil {
		t.Fatal(err)
	}
	return f
}

func sha256Hex(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

func (f *testFixture) baToken(user, org string, expIn time.Duration, aud string) string {
	now := time.Now()
	claims := jwt.MapClaims{
		"sub": user, "activeOrganizationId": org, "iss": "https://app.zc8.test",
		"aud": aud, "iat": now.Unix(), "exp": now.Add(expIn).Unix(),
	}
	tok := jwt.NewWithClaims(jwt.SigningMethodEdDSA, claims)
	s, err := tok.SignedString(f.privKey)
	if err != nil {
		panic(err)
	}
	return s
}

// ===== Callout process lifecycle =====

type callouts struct {
	procs []*exec.Cmd
}

func buildCalloutBinary(t *testing.T) string {
	t.Helper()
	bin := filepath.Join(t.TempDir(), "nats-auth")
	cmd := exec.Command("go", "build", "-o", bin, ".")
	cmd.Dir = "."
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("go build nats-auth: %v\n%s", err, out)
	}
	return bin
}

func startCallouts(t *testing.T, fx *testFixture, bin string, n int, evil bool) *callouts {
	t.Helper()
	keys := keysDir(t)
	svcURLs := []string{url0, url1, url2}
	c := &callouts{}
	for i := 0; i < n; i++ {
		cmd := exec.Command(bin)
		cmd.Env = append(os.Environ(),
			// Empty DATABASE_URL forces main.go onto these JSON fixtures even if the developer's shell
			// exports one (exec keeps the last duplicate).
			"DATABASE_URL=",
			"STUB_IDENTITIES="+filepath.Join(fx.dir, "identities.json"),
			"BETTER_AUTH_PUBKEY="+filepath.Join(fx.dir, "ba.pub.pem"),
			"AUTH_SIGNING_SEED="+filepath.Join(keys, "auth-signing.nk"),
			"AUTH_XKEY_SEED="+filepath.Join(keys, "auth-xkey.nk"),
			"SK_DEVICE="+filepath.Join(keys, "sk-device.nk"),
			"SK_MEMBER="+filepath.Join(keys, "sk-member.nk"),
			"SK_ORGADMIN="+filepath.Join(keys, "sk-orgadmin.nk"),
			"SK_PUBLIC="+filepath.Join(keys, "sk-public.nk"),
			"APP_ACCOUNT="+filepath.Join(keys, "app-account.pub"),
			"AUTH_ACCOUNT="+filepath.Join(keys, "auth-account.pub"),
			"AUTH_SERVICE_CREDS="+credsPath(t, "auth-service"),
			"NATS_URL="+svcURLs[(i*2)%3],
		)
		if evil {
			cmd.Env = append(cmd.Env, "EVIL_OVERGRANT=1")
		}
		logFile, err := os.Create(fmt.Sprintf("/tmp/zc8-callout%d.log", i))
		if err != nil {
			t.Fatal(err)
		}
		cmd.Stdout = logFile
		cmd.Stderr = logFile
		if err := cmd.Start(); err != nil {
			t.Fatalf("start callout %d: %v", i, err)
		}
		c.procs = append(c.procs, cmd)
	}
	time.Sleep(2 * time.Second)
	return c
}

func (c *callouts) stop() {
	for _, p := range c.procs {
		_ = p.Process.Signal(os.Interrupt)
	}
	for _, p := range c.procs {
		done := make(chan error, 1)
		go func() { done <- p.Wait() }()
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			_ = p.Process.Kill()
		}
	}
}

// ===== Client helpers =====

type client struct {
	nc   *nats.Conn
	errs []string
}

func (c *client) canSub(subj string) bool {
	n := len(c.errs)
	sub, err := c.nc.SubscribeSync(subj)
	if err != nil {
		return false
	}
	defer sub.Unsubscribe()
	_ = c.nc.Flush()
	time.Sleep(300 * time.Millisecond)
	return len(c.errs) == n
}

func (c *client) canPub(subj string) bool {
	n := len(c.errs)
	_ = c.nc.Publish(subj, []byte("x"))
	_ = c.nc.Flush()
	time.Sleep(300 * time.Millisecond)
	return len(c.errs) == n
}

func login(t *testing.T, token, url string) *client {
	t.Helper()
	c := &client{}
	nc, err := nats.Connect(url,
		nats.UserCredentials(credsPath(t, "sentinel")),
		nats.Token(token),
		nats.NoReconnect(),
		nats.Timeout(4*time.Second),
		nats.ErrorHandler(func(_ *nats.Conn, _ *nats.Subscription, err error) {
			c.errs = append(c.errs, err.Error())
		}),
	)
	if err != nil {
		t.Fatalf("login: %v", err)
	}
	c.nc = nc
	return c
}

func tryLogin(token, url string) (*nats.Conn, error) {
	return nats.Connect(url,
		nats.UserCredentials(mustCredsPathForFreeFunc("sentinel")),
		nats.Token(token),
		nats.NoReconnect(),
		nats.Timeout(4*time.Second),
	)
}

// mustCredsPathForFreeFunc exists only because rejected() below isn't a *testing.T method --
// it still needs the same .testdata/keys path credsPath(t, ...) computes.
func mustCredsPathForFreeFunc(name string) string {
	dir, _ := filepath.Abs(".testdata/keys")
	return filepath.Join(dir, name+".creds")
}

func rejected(token string) bool {
	nc, err := tryLogin(token, url0)
	if err != nil {
		return true
	}
	nc.Close()
	return false
}

func service(t *testing.T, name, url string) *nats.Conn {
	t.Helper()
	nc, err := nats.Connect(url, nats.UserCredentials(credsPath(t, name)), nats.Timeout(4*time.Second))
	if err != nil {
		t.Fatalf("service %s: %v", name, err)
	}
	return nc
}

func receives(t *testing.T, clientNC *nats.Conn, subj string, publisher *nats.Conn, pubSubj string) bool {
	t.Helper()
	got := make(chan []byte, 1)
	sub, err := clientNC.Subscribe(subj, func(m *nats.Msg) {
		select {
		case got <- m.Data:
		default:
		}
	})
	if err != nil {
		return false
	}
	defer sub.Unsubscribe()
	_ = clientNC.Flush()
	time.Sleep(200 * time.Millisecond)
	_ = publisher.Publish(pubSubj, []byte("hello"))
	_ = publisher.Flush()
	select {
	case <-got:
		return true
	case <-time.After(2 * time.Second):
		return false
	}
}

// ===== The 45 checks =====

func TestGrants(t *testing.T) {
	_ = keysDir(t) // skip early with a clear message if .testdata/keys wasn't extracted
	bin := buildCalloutBinary(t)
	fx := newTestFixture(t)
	c := startCallouts(t, fx, bin, 2, false)
	t.Cleanup(c.stop)

	parser := service(t, "parser", url1)
	defer parser.Close()
	pjs, err := parser.JetStream()
	if err != nil {
		t.Fatal(err)
	}

	// 1. Rejections
	t.Run("bad device secret rejected", func(t *testing.T) {
		if !rejected(fmt.Sprintf("zd1_%s_wrong", fx.devA)) {
			t.Error("expected rejection")
		}
	})
	t.Run("inactive device rejected", func(t *testing.T) {
		if !rejected(fmt.Sprintf("zd1_%s_x", fx.devB)) {
			t.Error("expected rejection")
		}
	})
	t.Run("revoked/unknown share token rejected", func(t *testing.T) {
		if !rejected("zp1_" + hexID()) {
			t.Error("expected rejection")
		}
	})
	t.Run("expired Better Auth JWT rejected", func(t *testing.T) {
		if !rejected(fx.baToken("alice", fx.orgA, -60*time.Second, "nats")) {
			t.Error("expected rejection")
		}
	})
	t.Run("Better Auth JWT for another audience rejected", func(t *testing.T) {
		if !rejected(fx.baToken("alice", fx.orgA, 900*time.Second, "web")) {
			t.Error("expected rejection")
		}
	})
	t.Run("user not member of active org rejected", func(t *testing.T) {
		if !rejected(fx.baToken("alice", fx.orgB, 900*time.Second, "nats")) {
			t.Error("expected rejection")
		}
	})
	t.Run("anonymous (no sentinel) rejected", func(t *testing.T) {
		nc, err := nats.Connect(url0, nats.NoReconnect(), nats.Timeout(4*time.Second))
		if err == nil {
			nc.Close()
			t.Error("expected rejection")
		}
	})

	// 2. Device
	dev := login(t, fmt.Sprintf("zd1_%s_%s", fx.devA, fx.secretA), url2)
	defer dev.nc.Close()
	t.Run("device: publish own ingest subject", func(t *testing.T) {
		if !dev.canPub(fmt.Sprintf("ingest.%s.%s", fx.orgA, fx.devA)) {
			t.Error("expected allow")
		}
	})
	t.Run("device: publish other device's subject denied", func(t *testing.T) {
		if dev.canPub(fmt.Sprintf("ingest.%s.%s", fx.orgA, fx.devB)) {
			t.Error("expected deny")
		}
	})
	t.Run("device: publish other org denied", func(t *testing.T) {
		if dev.canPub(fmt.Sprintf("ingest.%s.%s", fx.orgB, fx.devA)) {
			t.Error("expected deny")
		}
	})
	t.Run("device: publish rt.> denied", func(t *testing.T) {
		if dev.canPub(fmt.Sprintf("rt.%s.%s.p.%s", fx.orgA, fx.teamA1, fx.devA)) {
			t.Error("expected deny")
		}
	})
	t.Run("device: arbitrary _INBOX publish denied", func(t *testing.T) {
		if dev.canPub("_INBOX.abc") {
			t.Error("expected deny")
		}
	})
	t.Run("device: subscribe other device's commands denied", func(t *testing.T) {
		if dev.canSub(fmt.Sprintf("cmd.%s.%s", fx.orgA, fx.devB)) {
			t.Error("expected deny")
		}
	})
	dev2 := login(t, fmt.Sprintf("zd1_%s_%s", fx.devA, fx.secretA), url2)
	defer dev2.nc.Close()

	// 2b. INGEST: device publishes plainly, the stream stores it; adapters publish with ack.
	mark := hexID()
	t.Run("INGEST stores a device's plain publish", func(t *testing.T) {
		msg := nats.NewMsg(fmt.Sprintf("ingest.%s.%s", fx.orgA, fx.devA))
		msg.Data = []byte(mark)
		msg.Header.Set("Nats-Msg-Id", fx.devA+"-"+mark)
		if err := dev.nc.PublishMsg(msg); err != nil {
			t.Fatal(err)
		}
		_ = dev.nc.Flush()
		time.Sleep(500 * time.Millisecond)
		raw, err := pjs.GetLastMsg("INGEST", fmt.Sprintf("ingest.%s.%s", fx.orgA, fx.devA))
		if err != nil {
			t.Fatalf("get last msg: %v", err)
		}
		if string(raw.Data) != mark {
			t.Errorf("got %q, want %q", raw.Data, mark)
		}
	})

	adapters := service(t, "adapters", url0)
	defer adapters.Close()
	ajs, err := adapters.JetStream()
	if err != nil {
		t.Fatal(err)
	}
	var a1Seq uint64
	t.Run("adapters: publish to INGEST with ack", func(t *testing.T) {
		ack, err := ajs.Publish(fmt.Sprintf("ingest.%s.%s", fx.orgA, fx.devB), []byte("http-post"), nats.MsgId("u-"+mark))
		if err != nil {
			t.Fatalf("publish: %v", err)
		}
		if ack.Stream != "INGEST" || ack.Sequence == 0 {
			t.Errorf("unexpected ack: %+v", ack)
		}
		a1Seq = ack.Sequence
	})
	t.Run("adapters: retry with same Msg-Id is a duplicate", func(t *testing.T) {
		ack, err := ajs.Publish(fmt.Sprintf("ingest.%s.%s", fx.orgA, fx.devB), []byte("http-post"), nats.MsgId("u-"+mark))
		if err != nil {
			t.Fatalf("publish: %v", err)
		}
		if !ack.Duplicate || ack.Sequence != a1Seq {
			t.Errorf("expected duplicate at seq %d, got %+v", a1Seq, ack)
		}
	})

	adaptersCheck := &client{}
	ad2, err := nats.Connect(url0, nats.UserCredentials(credsPath(t, "adapters")), nats.Timeout(4*time.Second),
		nats.ErrorHandler(func(_ *nats.Conn, _ *nats.Subscription, err error) {
			adaptersCheck.errs = append(adaptersCheck.errs, err.Error())
		}))
	if err != nil {
		t.Fatal(err)
	}
	adaptersCheck.nc = ad2
	t.Run("adapters: publish rt.> denied", func(t *testing.T) {
		if adaptersCheck.canPub(fmt.Sprintf("rt.%s.%s.t.%s", fx.orgA, fx.teamA1, fx.devA)) {
			t.Error("expected deny")
		}
	})
	t.Run("adapters: JetStream API denied", func(t *testing.T) {
		if adaptersCheck.canPub("$JS.API.STREAM.LIST") {
			t.Error("expected deny")
		}
	})
	ad2.Close()

	t.Run("parser: durable consumer on INGEST fetches and acks", func(t *testing.T) {
		sub, err := pjs.PullSubscribe("ingest.>", "parser-test", nats.BindStream("INGEST"))
		if err != nil {
			t.Fatalf("pull subscribe: %v", err)
		}
		msgs, err := sub.Fetch(2, nats.MaxWait(3*time.Second))
		if err != nil && len(msgs) == 0 {
			t.Fatalf("fetch: %v", err)
		}
		for _, m := range msgs {
			_ = m.AckSync()
		}
		if len(msgs) < 1 {
			t.Error("expected at least 1 message")
		}
		_ = pjs.DeleteConsumer("INGEST", "parser-test")
	})

	// 3. Commands: dispatcher -> device request-reply
	_, err = dev2.nc.Subscribe(fmt.Sprintf("cmd.%s.%s", fx.orgA, fx.devA), func(m *nats.Msg) {
		var body map[string]any
		_ = json.Unmarshal(m.Data, &body)
		reply, _ := json.Marshal(map[string]any{"id": body["id"], "status": "ok"})
		_ = m.Respond(reply)
	})
	if err != nil {
		t.Fatal(err)
	}
	_ = dev2.nc.Flush()
	disp := service(t, "dispatcher", url0)
	defer disp.Close()
	t.Run("command request-reply: device acks", func(t *testing.T) {
		payload, _ := json.Marshal(map[string]any{"id": "c1", "op": "reboot"})
		r, err := disp.Request(fmt.Sprintf("cmd.%s.%s", fx.orgA, fx.devA), payload, 3*time.Second)
		if err != nil {
			t.Fatalf("request: %v", err)
		}
		var body map[string]any
		_ = json.Unmarshal(r.Data, &body)
		if body["status"] != "ok" {
			t.Errorf("unexpected reply: %+v", body)
		}
	})
	t.Run("command to offline device: instant no-responders", func(t *testing.T) {
		_, err := disp.Request(fmt.Sprintf("cmd.%s.%s", fx.orgA, hexID()), []byte("{}"), 2*time.Second)
		if err != nats.ErrNoResponders {
			t.Errorf("expected ErrNoResponders, got %v", err)
		}
	})

	// 4. COMMANDS stream: per-message TTL + dedup by command id
	api := service(t, "api", url2)
	defer api.Close()
	ajs2, err := api.JetStream()
	if err != nil {
		t.Fatal(err)
	}
	cid := hexID()
	cmdSubj := fmt.Sprintf("commands.%s.%s", fx.orgA, fx.devA)
	var cmdSeq uint64
	t.Run("command dedup by id (second publish is duplicate)", func(t *testing.T) {
		msg1 := nats.NewMsg(cmdSubj)
		msg1.Data = []byte("open-valve")
		msg1.Header.Set("Nats-Msg-Id", cid)
		msg1.Header.Set("Nats-TTL", "2s")
		ack1, err := ajs2.PublishMsg(msg1)
		if err != nil {
			t.Fatalf("publish 1: %v", err)
		}
		cmdSeq = ack1.Sequence
		ack2, err := ajs2.PublishMsg(msg1)
		if err != nil {
			t.Fatalf("publish 2: %v", err)
		}
		if !ack2.Duplicate || ack1.Sequence != ack2.Sequence {
			t.Errorf("expected duplicate: ack1=%+v ack2=%+v", ack1, ack2)
		}
	})
	t.Run("expired command removed by per-message TTL", func(t *testing.T) {
		time.Sleep(3500 * time.Millisecond)
		_, err := ajs2.GetMsg("COMMANDS", cmdSeq)
		if err == nil {
			t.Error("expected the message to be gone")
		}
	})

	// 5. Browser member (one team)
	alice := login(t, fx.baToken("alice", fx.orgA, 900*time.Second, "nats"), url1)
	defer alice.nc.Close()
	t.Run("member: receives own team (team-visible)", func(t *testing.T) {
		if !receives(t, alice.nc, fmt.Sprintf("rt.%s.%s.>", fx.orgA, fx.teamA1), parser, fmt.Sprintf("rt.%s.%s.t.%s", fx.orgA, fx.teamA1, fx.devA)) {
			t.Error("expected to receive")
		}
	})
	t.Run("member: other team's team-visible denied", func(t *testing.T) {
		if alice.canSub(fmt.Sprintf("rt.%s.%s.t.>", fx.orgA, fx.teamA2)) {
			t.Error("expected deny")
		}
	})
	t.Run("member: other team's org-visible allowed", func(t *testing.T) {
		if !alice.canSub(fmt.Sprintf("rt.%s.%s.o.>", fx.orgA, fx.teamA2)) {
			t.Error("expected allow")
		}
	})
	t.Run("member: other org's org-visible denied", func(t *testing.T) {
		if alice.canSub(fmt.Sprintf("rt.%s.%s.o.>", fx.orgB, fx.teamB1)) {
			t.Error("expected deny")
		}
	})
	t.Run("member: any org's public allowed", func(t *testing.T) {
		if !alice.canSub(fmt.Sprintf("rt.%s.%s.p.>", fx.orgB, fx.teamB1)) {
			t.Error("expected allow")
		}
	})
	t.Run("member: cannot publish", func(t *testing.T) {
		if alice.canPub(fmt.Sprintf("rt.%s.%s.t.x", fx.orgA, fx.teamA1)) {
			t.Error("expected deny")
		}
	})
	t.Run("member: cannot read ingest", func(t *testing.T) {
		if alice.canSub(fmt.Sprintf("ingest.%s.>", fx.orgA)) {
			t.Error("expected deny")
		}
	})
	t.Run("member: cannot touch JetStream API", func(t *testing.T) {
		if alice.canPub("$JS.API.STREAM.LIST") {
			t.Error("expected deny")
		}
	})

	// 6. Member of two teams, member of no team
	carol := login(t, fx.baToken("carol", fx.orgA, 900*time.Second, "nats"), url0)
	defer carol.nc.Close()
	t.Run("member of 2 teams: team 1 allowed", func(t *testing.T) {
		if !carol.canSub(fmt.Sprintf("rt.%s.%s.t.>", fx.orgA, fx.teamA1)) {
			t.Error("expected allow")
		}
	})
	t.Run("member of 2 teams: team 2 allowed", func(t *testing.T) {
		if !carol.canSub(fmt.Sprintf("rt.%s.%s.t.>", fx.orgA, fx.teamA2)) {
			t.Error("expected allow")
		}
	})
	dave := login(t, fx.baToken("dave", fx.orgA, 900*time.Second, "nats"), url0)
	defer dave.nc.Close()
	t.Run("member with no team: org-visible allowed", func(t *testing.T) {
		if !dave.canSub(fmt.Sprintf("rt.%s.*.o.>", fx.orgA)) {
			t.Error("expected allow")
		}
	})
	t.Run("member with no team: team-visible denied", func(t *testing.T) {
		if dave.canSub(fmt.Sprintf("rt.%s.%s.t.>", fx.orgA, fx.teamA1)) {
			t.Error("expected deny")
		}
	})

	// 7. Org admin
	bob := login(t, fx.baToken("bob", fx.orgA, 900*time.Second, "nats"), url2)
	defer bob.nc.Close()
	t.Run("orgadmin: everything live in own org", func(t *testing.T) {
		if !bob.canSub(fmt.Sprintf("rt.%s.>", fx.orgA)) {
			t.Error("expected allow")
		}
	})
	t.Run("orgadmin: other org denied", func(t *testing.T) {
		if bob.canSub(fmt.Sprintf("rt.%s.>", fx.orgB)) {
			t.Error("expected deny")
		}
	})
	t.Run("orgadmin: other org's public allowed", func(t *testing.T) {
		if !bob.canSub(fmt.Sprintf("rt.%s.*.p.>", fx.orgB)) {
			t.Error("expected allow")
		}
	})

	// 8. Public dashboard visitor
	vis := login(t, "zp1_"+fx.share1, url1)
	defer vis.nc.Close()
	t.Run("public: receives its dashboard feed", func(t *testing.T) {
		if !receives(t, vis.nc, fmt.Sprintf("pub.%s.>", fx.dash1), parser, fmt.Sprintf("pub.%s.w1", fx.dash1)) {
			t.Error("expected to receive")
		}
	})
	t.Run("public: other dashboard denied", func(t *testing.T) {
		if vis.canSub(fmt.Sprintf("pub.%s.>", fx.dash2)) {
			t.Error("expected deny")
		}
	})
	t.Run("public: rt.> denied", func(t *testing.T) {
		if vis.canSub("rt.*.*.p.>") {
			t.Error("expected deny")
		}
	})
	t.Run("public: cannot publish", func(t *testing.T) {
		if vis.canPub(fmt.Sprintf("pub.%s.w1", fx.dash1)) {
			t.Error("expected deny")
		}
	})

	c.stop()

	// 9. Callouts shared the load (queue group) and both actually handled grants, not just one.
	t.Run("2 callout replicas shared logins (queue group)", func(t *testing.T) {
		counts := make([]int, 2)
		for i := range counts {
			raw, err := os.ReadFile(fmt.Sprintf("/tmp/zc8-callout%d.log", i))
			if err != nil {
				t.Fatalf("read callout%d.log: %v", i, err)
			}
			counts[i] = strings.Count(string(raw), "grant")
		}
		if counts[0] == 0 || counts[1] == 0 {
			t.Errorf("expected both replicas to have handled at least one grant, got %v", counts)
		}
	})

	// 9/10. Over-granting callout: the server refuses any user JWT signed by a scoped key
	// that carries its own permissions (fails closed), regardless of what the callout claims.
	evilC := startCallouts(t, fx, bin, 1, true)
	t.Run("over-granting callout: device login refused", func(t *testing.T) {
		if !rejected(fmt.Sprintf("zd1_%s_%s", fx.devA, fx.secretA)) {
			t.Error("expected rejection")
		}
	})
	t.Run("over-granting callout: member login refused", func(t *testing.T) {
		if !rejected(fx.baToken("alice", fx.orgA, 900*time.Second, "nats")) {
			t.Error("expected rejection")
		}
	})
	evilC.stop()
}
