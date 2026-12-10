package internal

import (
	"context"
	"encoding/base64"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

// System: host facts for the heartbeat and the commands behind agent commands. Every command is a
// setting (reboot_cmd, screen_on_cmd, screen_off_cmd, screenshot_cmd) because kiosks differ; the
// defaults per OS are in defaultCommands. A command containing {out} writes its image to that file
// instead of stdout. Empty = the agent's built-in way, where it has one (Windows screen power).
type System struct {
	RebootCmd     string
	ScreenOnCmd   string
	ScreenOffCmd  string
	ScreenshotCmd []string // tried in order
	started       time.Time
}

type commands struct {
	reboot, screenOn, screenOff string
	screenshot                  []string
}

func defaultCommands() commands {
	switch runtime.GOOS {
	case "darwin":
		return commands{
			// sudoers: "{user} ALL=(root) NOPASSWD: /sbin/shutdown"
			reboot:    "sudo -n /sbin/shutdown -r now",
			screenOn:  "caffeinate -u -t 2",
			screenOff: "pmset displaysleepnow",
			// needs Screen Recording permission (System Settings > Privacy & Security)
			screenshot: []string{"screencapture -x -t jpg {out}"},
		}
	case "windows":
		return commands{
			reboot: "shutdown /r /t 0",
			// screen power: built in (system_windows.go)
			screenshot: []string{`Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $b=[System.Windows.Forms.SystemInformation]::VirtualScreen; $bmp=New-Object System.Drawing.Bitmap $b.Width,$b.Height; $g=[System.Drawing.Graphics]::FromImage($bmp); $g.CopyFromScreen($b.Left,$b.Top,0,0,$bmp.Size); $bmp.Save('{out}',[System.Drawing.Imaging.ImageFormat]::Jpeg)`},
		}
	default:
		return commands{
			// sudoers: "{user} ALL=(root) NOPASSWD: /sbin/reboot"
			reboot:     "sudo -n /sbin/reboot",
			screenOn:   "echo 'on 0' | cec-client -s -d 1",
			screenOff:  "echo 'standby 0' | cec-client -s -d 1",
			screenshot: []string{"grim -t jpeg -q 60 -", "scrot -o -q 60 /dev/stdout", "import -window root -quality 60 jpeg:-"},
		}
	}
}

func NewSystem() *System {
	d := defaultCommands()
	s := &System{RebootCmd: d.reboot, ScreenOnCmd: d.screenOn, ScreenOffCmd: d.screenOff, ScreenshotCmd: d.screenshot, started: time.Now()}
	if v := Setting("reboot_cmd"); v != "" {
		s.RebootCmd = v
	}
	if v := Setting("screen_on_cmd"); v != "" {
		s.ScreenOnCmd = v
	}
	if v := Setting("screen_off_cmd"); v != "" {
		s.ScreenOffCmd = v
	}
	if v := Setting("screenshot_cmd"); v != "" {
		s.ScreenshotCmd = []string{v}
	}
	return s
}

func (s *System) shell(ctx context.Context, cmd string) ([]byte, error) {
	c := shellCommand(ctx, cmd)
	hideConsole(c)
	out, err := c.Output()
	if ee := (&exec.ExitError{}); errors.As(err, &ee) && len(ee.Stderr) > 0 {
		return out, errors.New(strings.TrimSpace(string(ee.Stderr)))
	}
	return out, err
}

func (s *System) Reboot(ctx context.Context) error {
	if s.RebootCmd == "" {
		return errors.New("no reboot command (set reboot_cmd)")
	}
	_, err := s.shell(ctx, s.RebootCmd)
	return err
}

func (s *System) Screen(ctx context.Context, on bool) error {
	c := s.ScreenOffCmd
	if on {
		c = s.ScreenOnCmd
	}
	if c == "" {
		return screenPower(on)
	}
	_, err := s.shell(ctx, c)
	return err
}

// Screenshot returns base64 JPEG/PNG, capped so it fits one NATS message.
func (s *System) Screenshot(ctx context.Context) (string, error) {
	var last error
	for _, c := range s.ScreenshotCmd {
		out, err := s.capture(ctx, c)
		if err == nil && len(out) > 0 {
			if len(out) > 700_000 {
				return "", errors.New("screenshot too large (set screenshot_cmd with a lower quality/resolution)")
			}
			return base64.StdEncoding.EncodeToString(out), nil
		}
		last = err
	}
	return "", errors.Join(errors.New("no screenshot tool worked (Linux: install grim, scrot or imagemagick; macOS: allow Screen Recording; or set screenshot_cmd)"), last)
}

func (s *System) capture(ctx context.Context, cmd string) ([]byte, error) {
	if !strings.Contains(cmd, "{out}") {
		return s.shell(ctx, cmd)
	}
	f, err := os.CreateTemp("", "kiozc-shot-*.jpg")
	if err != nil {
		return nil, err
	}
	path := f.Name()
	_ = f.Close()
	defer os.Remove(path)
	if _, err := s.shell(ctx, strings.ReplaceAll(cmd, "{out}", filepath.ToSlash(path))); err != nil {
		return nil, err
	}
	return os.ReadFile(path)
}

// Facts for the heartbeat; what an OS can't tell is simply omitted (hostFacts per OS).
func (s *System) Facts() map[string]any {
	f := map[string]any{"os": runtime.GOOS, "arch": runtime.GOARCH, "agent_uptime_s": int(time.Since(s.started).Seconds())}
	if h, err := os.Hostname(); err == nil {
		f["hostname"] = h
	}
	hostFacts(f)
	return f
}
