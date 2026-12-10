package internal

import (
	"fmt"
	"html"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

func plistPath() string {
	home, _ := os.UserHomeDir()
	return filepath.Join(home, "Library", "LaunchAgents", ServiceLabel+".plist")
}

func plistFile(bin string, args []string, stateDir string) string {
	var b strings.Builder
	b.WriteString("    <string>" + html.EscapeString(bin) + "</string>\n")
	for _, a := range append(args, "--log", filepath.Join(stateDir, "agent.log")) {
		b.WriteString("    <string>" + html.EscapeString(a) + "</string>\n")
	}
	return fmt.Sprintf(`<?xml version="1.0" encoding="UTF-8"?>
<!-- kiozc agent (zc8 TVs) -- written by "kiozc-agent install". A LaunchAgent: it runs in this
     user's GUI session, where the kiosk windows go. -->
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>%s</string>
  <key>ProgramArguments</key>
  <array>
%s  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>5</integer>
  <key>ProcessType</key><string>Interactive</string>
</dict>
</plist>
`, ServiceLabel, b.String())
}

func domain() string { return fmt.Sprintf("gui/%d", os.Getuid()) }

func launchctl(args ...string) error {
	out, err := exec.Command("launchctl", args...).CombinedOutput()
	if err != nil {
		return fmt.Errorf("launchctl %s: %v %s", strings.Join(args, " "), err, strings.TrimSpace(string(out)))
	}
	return nil
}

func installService(bin string, args []string, stateDir string) error {
	// A downloaded binary carries the quarantine flag; launchd would refuse to run it.
	_ = exec.Command("xattr", "-d", "com.apple.quarantine", bin).Run()
	p := plistPath()
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return err
	}
	if err := os.WriteFile(p, []byte(plistFile(bin, args, stateDir)), 0o644); err != nil {
		return err
	}
	_ = launchctl("bootout", domain()+"/"+ServiceLabel)
	if err := launchctl("bootstrap", domain(), p); err != nil {
		return err
	}
	_ = launchctl("enable", domain()+"/"+ServiceLabel)
	return nil
}

func stopService() error { return launchctl("bootout", domain()+"/"+ServiceLabel) }

func uninstallService() error {
	_ = stopService()
	if err := os.Remove(plistPath()); err != nil && !os.IsNotExist(err) {
		return err
	}
	return nil
}

func ServiceStatus() string {
	if _, err := os.Stat(plistPath()); err != nil {
		return "not installed"
	}
	if exec.Command("launchctl", "print", domain()+"/"+ServiceLabel).Run() != nil {
		return "installed, not loaded (log in as this user, or run install again)"
	}
	return "loaded  (logs: " + filepath.Join(DefaultStateDir(), "agent.log") + ")"
}
