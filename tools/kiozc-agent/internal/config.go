package internal

import (
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
)

// Settings come from, in order: the environment (KIOZC_API_URL; the 0.2 names ZC8_API_URL still
// work), then {state dir}/config.json, which `kiozc-agent install` writes ({"api_url": "..."}).
// A file works the same on Linux, macOS and Windows, where services don't inherit a shell's env.
var settings struct {
	sync.Mutex
	file map[string]string
}

// SettingKeys: every setting the agent reads (README.md).
var SettingKeys = []string{"api_url", "web_url", "monitors", "browser", "browser_args", "no_browser", "reboot_cmd", "screen_on_cmd", "screen_off_cmd", "screenshot_cmd", "release_keys", "channel", "auto_update"}

func Setting(key string) string {
	up := strings.ToUpper(key)
	for _, prefix := range []string{"KIOZC_", "ZC8_"} {
		if v := os.Getenv(prefix + up); v != "" {
			return v
		}
	}
	settings.Lock()
	defer settings.Unlock()
	return settings.file[key]
}

func ConfigPath(stateDir string) string { return filepath.Join(stateDir, "config.json") }

// LoadConfig reads {stateDir}/config.json; a missing file is fine (env only).
func LoadConfig(stateDir string) error {
	m := map[string]string{}
	b, err := os.ReadFile(ConfigPath(stateDir))
	if err != nil && !os.IsNotExist(err) {
		return err
	}
	if err == nil {
		if err := json.Unmarshal(b, &m); err != nil {
			return err
		}
	}
	settings.Lock()
	settings.file = m
	settings.Unlock()
	return nil
}

// SaveConfig writes the settings that are set (0600: it can name commands the agent runs).
func SaveConfig(stateDir string, m map[string]string) error {
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		return err
	}
	clean := map[string]string{}
	for k, v := range m {
		if v != "" {
			clean[k] = v
		}
	}
	b, _ := json.MarshalIndent(clean, "", "  ")
	tmp := ConfigPath(stateDir) + ".tmp"
	if err := os.WriteFile(tmp, append(b, '\n'), 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, ConfigPath(stateDir)); err != nil {
		return err
	}
	settings.Lock()
	settings.file = clean
	settings.Unlock()
	return nil
}

// DefaultStateDir: where the token, config, browser profiles and logs live -- per user, because
// the agent runs in the desktop session of the account that logs in automatically.
//
//	Linux    $XDG_STATE_HOME/kiozc-agent (~/.local/state/kiozc-agent)
//	macOS    ~/Library/Application Support/kiozc-agent
//	Windows  %LOCALAPPDATA%\kiozc-agent
func DefaultStateDir() string {
	for _, k := range []string{"KIOZC_STATE_DIR", "ZC8_STATE_DIR"} {
		if v := os.Getenv(k); v != "" {
			return v
		}
	}
	home, _ := os.UserHomeDir()
	switch runtime.GOOS {
	case "windows":
		if v := os.Getenv("LOCALAPPDATA"); v != "" {
			return filepath.Join(v, "kiozc-agent")
		}
		return filepath.Join(home, "AppData", "Local", "kiozc-agent")
	case "darwin":
		return filepath.Join(home, "Library", "Application Support", "kiozc-agent")
	default:
		if v := os.Getenv("XDG_STATE_HOME"); v != "" {
			return filepath.Join(v, "kiozc-agent")
		}
		return filepath.Join(home, ".local", "state", "kiozc-agent")
	}
}
