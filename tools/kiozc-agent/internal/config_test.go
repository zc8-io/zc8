package internal

import (
	"os"
	"path/filepath"
	"testing"
)

func TestSettingsEnvBeatsFileAndLegacyNamesWork(t *testing.T) {
	dir := t.TempDir()
	if err := SaveConfig(dir, map[string]string{"api_url": "https://file.example", "browser": "", "web_url": "https://web.example"}); err != nil {
		t.Fatal(err)
	}
	if st, _ := os.Stat(ConfigPath(dir)); st.Mode().Perm() != 0o600 {
		t.Fatalf("config mode %v", st.Mode().Perm())
	}
	if err := LoadConfig(dir); err != nil {
		t.Fatal(err)
	}
	if got := Setting("api_url"); got != "https://file.example" {
		t.Fatalf("file: %q", got)
	}
	t.Setenv("ZC8_API_URL", "https://legacy.example")
	if got := Setting("api_url"); got != "https://legacy.example" {
		t.Fatalf("legacy env: %q", got)
	}
	t.Setenv("KIOZC_API_URL", "https://env.example")
	if got := Setting("api_url"); got != "https://env.example" {
		t.Fatalf("env: %q", got)
	}
	if Setting("browser") != "" || Setting("web_url") != "https://web.example" {
		t.Fatal("empty values aren't stored; others are")
	}
}

func TestParseScreensFromMacOS(t *testing.T) {
	ms := ParseScreens([]byte(`[{"name":"Built-in","x":0,"y":0,"width":1512,"height":982,"primary":true},{"name":"LG","x":1512,"y":-98.5,"width":1080,"height":1920},{"name":"off","width":0,"height":0}]`))
	if len(ms) != 2 || ms[1].X != 1512 || ms[1].Y != -98 && ms[1].Y != -99 || ms[1].Height != 1920 || !ms[0].Primary {
		t.Fatalf("%+v", ms)
	}
}

func TestRunArgsCarryCustomStateDir(t *testing.T) {
	if a := runArgs(DefaultStateDir()); len(a) != 1 || a[0] != "run" {
		t.Fatalf("%v", a)
	}
	if a := runArgs(filepath.Join(t.TempDir(), "kiozc-agent")); len(a) != 3 || a[1] != "--state-dir" {
		t.Fatalf("%v", a)
	}
}

func TestPurgeOnlyRemovesAKiozcDirectory(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "somewhere-else")
	_ = os.MkdirAll(dir, 0o700)
	t.Setenv("HOME", t.TempDir()) // InstalledBinary under a throwaway home
	t.Setenv("LOCALAPPDATA", t.TempDir())
	err := Uninstall(dir, true)
	if _, statErr := os.Stat(dir); statErr != nil {
		t.Fatalf("removed a non-kiozc directory (err %v)", err)
	}
}
