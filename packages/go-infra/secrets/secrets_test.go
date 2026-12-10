package secrets

import (
	"os"
	"os/exec"
	"testing"
)

// Round-trip against the real apps/api encryptor (bun), so the two implementations can't drift.
func TestOpenMatchesAPIEncryption(t *testing.T) {
	if _, err := exec.LookPath("bun"); err != nil {
		t.Skip("bun not installed")
	}
	key := "q83vEjR9n3xY7c2Jx3m8Gk1yYk2b0nqZp5m6v7w8x9A=" // test-only key
	t.Setenv("SECRETS_KEY", key)
	cmd := exec.Command("bun", "-e", `import { encryptSecret } from "./src/lib/secrets"; console.log(encryptSecret("hunter2 ✓"))`)
	cmd.Dir = "../../../apps/api"
	cmd.Env = append(os.Environ(), "SECRETS_KEY="+key)
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("bun encrypt: %v", err)
	}
	box, err := FromEnv()
	if err != nil {
		t.Fatal(err)
	}
	got, err := box.Open(string(out[:len(out)-1]))
	if err != nil || got != "hunter2 ✓" {
		t.Fatalf("Open = %q, %v", got, err)
	}
	if _, err := box.Open("v1:AAAA:BBBB"); err == nil {
		t.Fatal("garbage decrypted")
	}
}
