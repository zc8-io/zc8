package internal

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// findSession: a user service can start before the desktop session exports its display. Find the
// session's Wayland socket or X display so the browser and wlr-randr/xrandr reach it.
func findSession() {
	if os.Getenv("WAYLAND_DISPLAY") != "" || os.Getenv("DISPLAY") != "" {
		return
	}
	run := os.Getenv("XDG_RUNTIME_DIR")
	if run == "" {
		run = fmt.Sprintf("/run/user/%d", os.Getuid())
		_ = os.Setenv("XDG_RUNTIME_DIR", run)
	}
	if socks, _ := filepath.Glob(filepath.Join(run, "wayland-[0-9]*")); len(socks) > 0 {
		for _, s := range socks {
			if !strings.HasSuffix(s, ".lock") {
				_ = os.Setenv("WAYLAND_DISPLAY", filepath.Base(s))
				return
			}
		}
	}
	if xs, _ := filepath.Glob("/tmp/.X11-unix/X[0-9]*"); len(xs) > 0 {
		_ = os.Setenv("DISPLAY", ":"+strings.TrimPrefix(filepath.Base(xs[0]), "X"))
	}
}
