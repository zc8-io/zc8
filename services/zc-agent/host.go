package main

import (
	"bufio"
	"os"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

var cpuPrev struct {
	sync.Mutex
	idle, total uint64
}

// hostStats: CPU (since the previous beat), memory, the disk STATE_DIR is on, load. Linux /proc; elsewhere
// only the disk.
func hostStats(path string) map[string]any {
	out := map[string]any{}
	var st syscall.Statfs_t
	if syscall.Statfs(path, &st) == nil && st.Blocks > 0 {
		total := float64(st.Blocks) * float64(st.Bsize)
		free := float64(st.Bavail) * float64(st.Bsize)
		out["diskPct"] = round1(100 * (1 - free/total))
		out["diskFreeGB"] = round1(free / (1 << 30))
	}
	if b, err := os.ReadFile("/proc/loadavg"); err == nil {
		if f := strings.Fields(string(b)); len(f) > 0 {
			if v, err := strconv.ParseFloat(f[0], 64); err == nil {
				out["load1"] = v
			}
		}
	}
	if f, err := os.Open("/proc/meminfo"); err == nil {
		vals := map[string]float64{}
		s := bufio.NewScanner(f)
		for s.Scan() {
			p := strings.Fields(s.Text())
			if len(p) >= 2 {
				v, _ := strconv.ParseFloat(p[1], 64)
				vals[strings.TrimSuffix(p[0], ":")] = v
			}
		}
		f.Close()
		if vals["MemTotal"] > 0 {
			out["memPct"] = round1(100 * (1 - vals["MemAvailable"]/vals["MemTotal"]))
		}
	}
	if b, err := os.ReadFile("/proc/stat"); err == nil {
		line := strings.SplitN(string(b), "\n", 2)[0]
		f := strings.Fields(line)
		if len(f) > 4 && f[0] == "cpu" {
			var total, idle uint64
			for i, x := range f[1:] {
				v, _ := strconv.ParseUint(x, 10, 64)
				total += v
				if i == 3 || i == 4 { // idle + iowait
					idle += v
				}
			}
			cpuPrev.Lock()
			if cpuPrev.total > 0 && total > cpuPrev.total {
				out["cpuPct"] = round1(100 * (1 - float64(idle-cpuPrev.idle)/float64(total-cpuPrev.total)))
			}
			cpuPrev.idle, cpuPrev.total = idle, total
			cpuPrev.Unlock()
		}
	}
	return out
}

func round1(v float64) float64 { return float64(int(v*10+0.5)) / 10 }

func (a *agent) lastBackup() map[string]any {
	fi, err := os.Stat(a.state + "/backup.ok")
	if err != nil {
		return map[string]any{"lastAt": nil, "ok": false}
	}
	return map[string]any{"lastAt": fi.ModTime().UTC().Format(time.RFC3339), "ok": true}
}
