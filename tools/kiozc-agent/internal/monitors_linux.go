package internal

import (
	"context"
	"os"
	"os/exec"
)

// Linux: wlr-randr on Wayland (labwc/wayfire on Raspberry Pi OS), xrandr on X11.
func detectNative(ctx context.Context) []Monitor {
	findSession()
	if os.Getenv("WAYLAND_DISPLAY") != "" {
		if out, err := exec.CommandContext(ctx, "wlr-randr", "--json").Output(); err == nil {
			if ms := ParseWlrRandr(out); len(ms) > 0 {
				return ms
			}
		}
	}
	if out, err := exec.CommandContext(ctx, "xrandr", "--listmonitors").Output(); err == nil {
		return ParseXrandrMonitors(string(out))
	}
	return nil
}
