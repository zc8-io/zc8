package internal

import (
	"fmt"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"strings"
)

func unitPath() string {
	base := os.Getenv("XDG_CONFIG_HOME")
	if base == "" {
		home, _ := os.UserHomeDir()
		base = filepath.Join(home, ".config")
	}
	return filepath.Join(base, "systemd", "user", "kiozc-agent.service")
}

func unitFile(bin string, args []string) string {
	q := []string{systemdQuote(bin)}
	for _, a := range args {
		q = append(q, systemdQuote(a))
	}
	return fmt.Sprintf(`# kiozc agent (zc8 TVs, DECISIONS.md D34/D49) -- written by "kiozc-agent install".
# A user unit: it runs in this user's desktop session, where the kiosk windows go.
[Unit]
Description=kiozc agent (zc8 TVs)
After=graphical-session.target network-online.target
Wants=network-online.target

[Service]
ExecStart=%s
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
`, strings.Join(q, " "))
}

func systemdQuote(s string) string {
	if !strings.ContainsAny(s, " \t\"'\\") {
		return s
	}
	return `"` + strings.NewReplacer(`\`, `\\`, `"`, `\"`).Replace(s) + `"`
}

func systemctl(args ...string) error {
	out, err := exec.Command("systemctl", append([]string{"--user"}, args...)...).CombinedOutput()
	if err != nil {
		return fmt.Errorf("systemctl --user %s: %v %s", strings.Join(args, " "), err, strings.TrimSpace(string(out)))
	}
	return nil
}

func installService(bin string, args []string, _ string) error {
	p := unitPath()
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return err
	}
	if err := os.WriteFile(p, []byte(unitFile(bin, args)), 0o644); err != nil {
		return err
	}
	if err := systemctl("daemon-reload"); err != nil {
		return err
	}
	// Start the user's systemd at boot even before the session; the agent waits for the display.
	if u, err := user.Current(); err == nil {
		if err := exec.Command("loginctl", "enable-linger", u.Username).Run(); err != nil {
			fmt.Fprintf(os.Stderr, "note: loginctl enable-linger %s failed (%v); the agent still starts when %s logs in\n", u.Username, err, u.Username)
		}
	}
	if err := systemctl("enable", "kiozc-agent.service"); err != nil {
		return err
	}
	return systemctl("restart", "kiozc-agent.service")
}

func stopService() error { return systemctl("stop", "kiozc-agent.service") }

func uninstallService() error {
	_ = systemctl("disable", "--now", "kiozc-agent.service")
	if err := os.Remove(unitPath()); err != nil && !os.IsNotExist(err) {
		return err
	}
	return systemctl("daemon-reload")
}

func ServiceStatus() string {
	out, _ := exec.Command("systemctl", "--user", "is-active", "kiozc-agent.service").Output()
	s := strings.TrimSpace(string(out))
	if s == "" {
		s = "not installed"
	}
	return s + "  (logs: journalctl --user -u kiozc-agent -f)"
}
