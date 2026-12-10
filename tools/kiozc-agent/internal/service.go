package internal

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
)

// Installing the agent as a background service (README.md "Install"). It must run inside the
// desktop session of the account that logs in automatically -- a system service (systemd system
// unit, launchd daemon, Windows service) runs outside any session and can't put windows on the
// screens. So, per OS, the per-user mechanism that starts with that session and restarts the agent:
//
//	Linux    systemd user unit ~/.config/systemd/user/kiozc-agent.service (+ linger)
//	macOS    launchd agent ~/Library/LaunchAgents/io.zc8.kiozc-agent.plist
//	Windows  Task Scheduler task "kiozc-agent", at logon of this user, restart on failure
//
// Install copies this binary to a fixed place (InstalledBinary), so running a newer download's
// `install` is also how it's updated; config.json keeps the settings across updates.
type InstallOptions struct {
	StateDir string
	Settings map[string]string // merged into config.json
}

const ServiceLabel = "io.zc8.kiozc-agent" // launchd label

func InstalledBinary() string {
	home, _ := os.UserHomeDir()
	switch runtime.GOOS {
	case "windows":
		base := os.Getenv("LOCALAPPDATA")
		if base == "" {
			base = filepath.Join(home, "AppData", "Local")
		}
		return filepath.Join(base, "Programs", "kiozc-agent", "kiozc-agent.exe")
	case "darwin":
		return filepath.Join(home, "Library", "Application Support", "kiozc-agent", "kiozc-agent")
	default:
		return filepath.Join(home, ".local", "bin", "kiozc-agent")
	}
}

// runArgs: what the service runs -- `run`, plus the state dir when it isn't the default.
func runArgs(stateDir string) []string {
	args := []string{"run"}
	if stateDir != "" && stateDir != DefaultStateDir() {
		args = append(args, "--state-dir", stateDir)
	}
	return args
}

func Install(o InstallOptions) error {
	if runtime.GOOS != "windows" && os.Geteuid() == 0 {
		return errors.New("run install as the desktop user that logs in automatically (not root/sudo): the agent opens its windows in that session")
	}
	if err := LoadConfig(o.StateDir); err != nil {
		return fmt.Errorf("read %s: %w", ConfigPath(o.StateDir), err)
	}
	merged := map[string]string{}
	settings.Lock()
	for k, v := range settings.file {
		merged[k] = v
	}
	settings.Unlock()
	for k, v := range o.Settings {
		if v != "" {
			merged[k] = v
		}
	}
	if merged["api_url"] == "" {
		return errors.New("--api is required the first time (the platform's address, e.g. https://zc8.example.com)")
	}
	if err := SaveConfig(o.StateDir, merged); err != nil {
		return err
	}
	_ = stopService() // replacing a running binary
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	target := InstalledBinary()
	if err := copyBinary(exe, target); err != nil {
		return fmt.Errorf("copy to %s: %w", target, err)
	}
	return installService(target, runArgs(o.StateDir), o.StateDir)
}

func Uninstall(stateDir string, purge bool) error {
	err := uninstallService()
	if rmErr := os.Remove(InstalledBinary()); rmErr != nil && !os.IsNotExist(rmErr) && err == nil {
		err = rmErr
	}
	if purge {
		// Only ever a directory named kiozc-agent: the token, config, browser profiles, logs.
		if filepath.Base(stateDir) != "kiozc-agent" {
			return errors.Join(err, fmt.Errorf("not removing %s (not a kiozc-agent state directory); remove it yourself", stateDir))
		}
		if rmErr := os.RemoveAll(stateDir); rmErr != nil {
			err = errors.Join(err, rmErr)
		}
	}
	return err
}

func copyBinary(src, dst string) error {
	if same(src, dst) {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return err
	}
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	tmp := dst + ".new"
	out, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o755)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		out.Close()
		return err
	}
	if err := out.Close(); err != nil {
		return err
	}
	return os.Rename(tmp, dst)
}

func same(a, b string) bool {
	sa, err1 := os.Stat(a)
	sb, err2 := os.Stat(b)
	return err1 == nil && err2 == nil && os.SameFile(sa, sb)
}
