//go:build !windows

package internal

import (
	"bytes"
	"context"
	"errors"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"syscall"
)

func shellCommand(ctx context.Context, cmd string) *exec.Cmd {
	return exec.CommandContext(ctx, "/bin/sh", "-c", cmd)
}

func screenPower(bool) error {
	return errors.New("no screen command (set screen_on_cmd / screen_off_cmd)")
}

// Linux facts from /proc and /sys (absent on macOS: omitted); disk free everywhere.
func hostFacts(f map[string]any) {
	if b, err := os.ReadFile("/sys/class/thermal/thermal_zone0/temp"); err == nil {
		if v, err := strconv.Atoi(strings.TrimSpace(string(b))); err == nil {
			f["cpu_temp_c"] = float64(v) / 1000
		}
	}
	if b, err := os.ReadFile("/proc/uptime"); err == nil {
		if fs := strings.Fields(string(b)); len(fs) > 0 {
			if v, err := strconv.ParseFloat(fs[0], 64); err == nil {
				f["uptime_s"] = int(v)
			}
		}
	}
	if b, err := os.ReadFile("/proc/loadavg"); err == nil {
		if fs := strings.Fields(string(b)); len(fs) > 0 {
			f["load1"] = fs[0]
		}
	}
	if b, err := os.ReadFile("/proc/meminfo"); err == nil {
		for _, line := range bytes.Split(b, []byte("\n")) {
			if fs := strings.Fields(string(line)); len(fs) >= 2 && fs[0] == "MemAvailable:" {
				if v, err := strconv.Atoi(fs[1]); err == nil {
					f["mem_available_mb"] = v / 1024
				}
			}
		}
	}
	var st syscall.Statfs_t
	if syscall.Statfs("/", &st) == nil {
		f["disk_free_mb"] = int(uint64(st.Bavail) * uint64(st.Bsize) / (1 << 20))
	}
}
