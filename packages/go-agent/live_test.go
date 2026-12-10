package agent

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	update "github.com/zc8-io/zc8/packages/go-update"
)

// TestLiveRelease: the whole self-update against a real platform, without installing any agent -- a stand-in
// file plays the installed binary. Opt-in:
//
//	AGENT_IT_API=http://localhost:3333 AGENT_IT_KEYS=<release public key> AGENT_IT_AGENT=kiozc-agent \
//	AGENT_IT_CHANNEL=beta go test -run TestLiveRelease -v .
//
// The platform must have a release signed by that key with the agent's binary for this platform, and its file
// hosted where the release says (agents.releaseBaseUrl or an absolute URL).
func TestLiveRelease(t *testing.T) {
	api, rawKeys := os.Getenv("AGENT_IT_API"), os.Getenv("AGENT_IT_KEYS")
	if api == "" || rawKeys == "" {
		t.Skip("AGENT_IT_API / AGENT_IT_KEYS not set")
	}
	keys, err := update.ParseKeys(rawKeys)
	if err != nil {
		t.Fatal(err)
	}
	agent := os.Getenv("AGENT_IT_AGENT")
	if agent == "" {
		agent = "kiozc-agent"
	}
	dir := t.TempDir()
	bin := filepath.Join(dir, agent)
	_ = os.WriteFile(bin, []byte("the old binary"), 0o755)
	u := &Updater{Agent: agent, Version: "0.0.1", Binary: bin, StateDir: dir, API: api, Channel: os.Getenv("AGENT_IT_CHANNEL"), Keys: keys, Logf: t.Logf}
	v, err := u.Check(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	st, _ := os.Stat(bin)
	t.Logf("installed %s: %d bytes at %s (previous kept: %v)", v, st.Size(), bin, exists(bin+".prev"))
	if !exists(bin + ".prev") {
		t.Fatal("previous binary not kept")
	}
	// the new version never heartbeats: rolled back after MaxStarts starts
	n := &Updater{Agent: agent, Version: v, Binary: bin, StateDir: dir}
	for i := 0; i <= MaxStarts; i++ {
		n.Guard()
	}
	if b, _ := os.ReadFile(bin); string(b) != "the old binary" {
		t.Fatal("not rolled back")
	}
}

func exists(p string) bool { _, err := os.Stat(p); return err == nil }
