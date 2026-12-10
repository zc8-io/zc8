package internal

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestLaunchAgentPlistIsValid(t *testing.T) {
	p := filepath.Join(t.TempDir(), "agent.plist")
	body := plistFile("/Users/x/Library/Application Support/kiozc-agent/kiozc-agent", []string{"run", "--state-dir", "/tmp/a&b"}, "/tmp/state")
	if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
	if out, err := exec.Command("plutil", "-lint", p).CombinedOutput(); err != nil {
		t.Fatalf("plutil: %v %s\n%s", err, out, body)
	}
	if !strings.Contains(body, "a&amp;b") || !strings.Contains(body, "/tmp/state/agent.log") {
		t.Fatal(body)
	}
}
