package internal

import (
	"fmt"
	"html"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"unicode/utf16"
)

const taskName = "kiozc-agent"

// taskXML: a logon task for this user, in their session (InteractiveToken), no time limit,
// restarted every minute if it stops, also on battery. A Windows service would run in session 0,
// which has no desktop to show the kiosk windows on.
func taskXML(bin string, args []string, stateDir string) string {
	user := os.Getenv("USERNAME")
	if d := os.Getenv("USERDOMAIN"); d != "" {
		user = d + `\` + user
	}
	all := append(append([]string{}, args...), "--log", filepath.Join(stateDir, "agent.log"))
	for i, a := range all {
		if strings.ContainsAny(a, " \t") {
			all[i] = `"` + a + `"`
		}
	}
	e := html.EscapeString
	return fmt.Sprintf(`<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>kiozc agent (zc8 TVs) -- written by "kiozc-agent install"</Description></RegistrationInfo>
  <Triggers><LogonTrigger><Enabled>true</Enabled><UserId>%s</UserId></LogonTrigger></Triggers>
  <Principals><Principal id="Author"><UserId>%s</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <StartWhenAvailable>true</StartWhenAvailable>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <RestartOnFailure><Interval>PT1M</Interval><Count>999</Count></RestartOnFailure>
    <IdleSettings><StopOnIdleEnd>false</StopOnIdleEnd><RestartOnIdle>false</RestartOnIdle></IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
  </Settings>
  <Actions Context="Author"><Exec><Command>%s</Command><Arguments>%s</Arguments></Exec></Actions>
</Task>
`, e(user), e(user), e(bin), e(strings.Join(all, " ")))
}

func schtasks(args ...string) error {
	c := exec.Command("schtasks.exe", args...)
	hideConsole(c)
	out, err := c.CombinedOutput()
	if err != nil {
		return fmt.Errorf("schtasks %s: %v %s", strings.Join(args, " "), err, strings.TrimSpace(string(out)))
	}
	return nil
}

func installService(bin string, args []string, stateDir string) error {
	// schtasks reads task XML as UTF-16 (with BOM).
	u := utf16.Encode([]rune(taskXML(bin, args, stateDir)))
	buf := make([]byte, 2, 2+2*len(u))
	buf[0], buf[1] = 0xFF, 0xFE
	for _, r := range u {
		buf = append(buf, byte(r), byte(r>>8))
	}
	f := filepath.Join(stateDir, "task.xml")
	if err := os.WriteFile(f, buf, 0o600); err != nil {
		return err
	}
	defer os.Remove(f)
	if err := schtasks("/Create", "/TN", taskName, "/XML", f, "/F"); err != nil {
		return err
	}
	return schtasks("/Run", "/TN", taskName)
}

func stopService() error { return schtasks("/End", "/TN", taskName) }

func uninstallService() error {
	_ = stopService()
	return schtasks("/Delete", "/TN", taskName, "/F")
}

func ServiceStatus() string {
	c := exec.Command("schtasks.exe", "/Query", "/TN", taskName, "/FO", "LIST")
	hideConsole(c)
	out, err := c.Output()
	if err != nil {
		return "not installed"
	}
	for _, line := range strings.Split(string(out), "\n") {
		if strings.HasPrefix(strings.TrimSpace(line), "Status:") {
			return strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(line), "Status:")) + "  (logs: " + filepath.Join(DefaultStateDir(), "agent.log") + ")"
		}
	}
	return "installed"
}
