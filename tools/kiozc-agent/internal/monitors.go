package internal

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

// Monitor is one physical output as the OS lays it out (pixels, virtual desktop coordinates).
type Monitor struct {
	Name    string `json:"name,omitempty"`
	X       int    `json:"x"`
	Y       int    `json:"y"`
	Width   int    `json:"width"`
	Height  int    `json:"height"`
	Primary bool   `json:"primary,omitempty"`
}

// DetectMonitors (DECISIONS.md D49): the `monitors` setting ("1920x1080+0+0,1080x1920+1920+0")
// wins; else what the OS reports (detectNative: wlr-randr / xrandr on Linux, NSScreen on macOS,
// EnumDisplayMonitors on Windows). Sorted top-left to bottom-right -- the order a screen's
// "physical output" index refers to. Empty when nothing can tell (one window, full screen).
func DetectMonitors() []Monitor {
	var ms []Monitor
	if v := Setting("monitors"); v != "" {
		ms = ParseMonitorList(v)
	} else {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		ms = detectNative(ctx)
	}
	SortMonitors(ms)
	return ms
}

func SortMonitors(ms []Monitor) {
	sort.SliceStable(ms, func(i, j int) bool {
		if ms[i].Y != ms[j].Y {
			return ms[i].Y < ms[j].Y
		}
		return ms[i].X < ms[j].X
	})
}

var geom = regexp.MustCompile(`^(\d+)x(\d+)\+(-?\d+)\+(-?\d+)$`)

// ParseMonitorList: "WxH+X+Y,WxH+X+Y" (the monitors setting).
func ParseMonitorList(v string) []Monitor {
	var out []Monitor
	for i, part := range strings.Split(v, ",") {
		m := geom.FindStringSubmatch(strings.TrimSpace(part))
		if m == nil {
			continue
		}
		w, _ := strconv.Atoi(m[1])
		h, _ := strconv.Atoi(m[2])
		x, _ := strconv.Atoi(m[3])
		y, _ := strconv.Atoi(m[4])
		out = append(out, Monitor{Name: fmt.Sprintf("output-%d", i+1), X: x, Y: y, Width: w, Height: h})
	}
	return out
}

// " 0: +*HDMI-1 1920/509x1080/286+0+0  HDMI-1"
var xrLine = regexp.MustCompile(`^\s*\d+:\s+\+?(\*?)(\S+)\s+(\d+)/\d+x(\d+)/\d+\+(-?\d+)\+(-?\d+)`)

func ParseXrandrMonitors(out string) []Monitor {
	var ms []Monitor
	for _, line := range strings.Split(out, "\n") {
		m := xrLine.FindStringSubmatch(line)
		if m == nil {
			continue
		}
		w, _ := strconv.Atoi(m[3])
		h, _ := strconv.Atoi(m[4])
		x, _ := strconv.Atoi(m[5])
		y, _ := strconv.Atoi(m[6])
		ms = append(ms, Monitor{Name: m[2], X: x, Y: y, Width: w, Height: h, Primary: m[1] == "*"})
	}
	return ms
}

func ParseWlrRandr(out []byte) []Monitor {
	var outs []struct {
		Name     string `json:"name"`
		Enabled  bool   `json:"enabled"`
		Position struct {
			X int `json:"x"`
			Y int `json:"y"`
		} `json:"position"`
		Transform string `json:"transform"`
		Modes     []struct {
			Width   int  `json:"width"`
			Height  int  `json:"height"`
			Current bool `json:"current"`
		} `json:"modes"`
	}
	if json.Unmarshal(out, &outs) != nil {
		return nil
	}
	var ms []Monitor
	for _, o := range outs {
		if !o.Enabled {
			continue
		}
		for _, md := range o.Modes {
			if !md.Current {
				continue
			}
			w, h := md.Width, md.Height
			if strings.Contains(o.Transform, "90") || strings.Contains(o.Transform, "270") {
				w, h = h, w
			}
			ms = append(ms, Monitor{Name: o.Name, X: o.Position.X, Y: o.Position.Y, Width: w, Height: h})
		}
	}
	return ms
}

// ParseScreens: the JSON monitorsScript prints on macOS -- NSScreen frames already turned into
// top-left coordinates, in points (what Chrome's --window-position takes).
func ParseScreens(out []byte) []Monitor {
	var raw []struct {
		Name    string  `json:"name"`
		X       float64 `json:"x"`
		Y       float64 `json:"y"`
		Width   float64 `json:"width"`
		Height  float64 `json:"height"`
		Primary bool    `json:"primary"`
	}
	if json.Unmarshal(out, &raw) != nil {
		return nil
	}
	ms := make([]Monitor, 0, len(raw))
	for _, r := range raw {
		if r.Width <= 0 || r.Height <= 0 {
			continue
		}
		ms = append(ms, Monitor{Name: r.Name, X: int(math.Round(r.X)), Y: int(math.Round(r.Y)), Width: int(math.Round(r.Width)), Height: int(math.Round(r.Height)), Primary: r.Primary})
	}
	return ms
}
