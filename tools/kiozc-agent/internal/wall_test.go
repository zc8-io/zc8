package internal

import (
	"slices"
	"strings"
	"testing"
)

func TestParseXrandrMonitors(t *testing.T) {
	out := "Monitors: 2\n 0: +*HDMI-1 1920/509x1080/286+0+0  HDMI-1\n 1: +HDMI-2 1080/286x1920/509+1920+0  HDMI-2\n"
	ms := ParseXrandrMonitors(out)
	if len(ms) != 2 || ms[0].Name != "HDMI-1" || !ms[0].Primary || ms[1].X != 1920 || ms[1].Height != 1920 {
		t.Fatalf("%+v", ms)
	}
}

func TestParseWlrRandrRotated(t *testing.T) {
	out := `[{"name":"HDMI-A-1","enabled":true,"position":{"x":0,"y":0},"transform":"normal","modes":[{"width":1920,"height":1080,"current":true}]},
	{"name":"HDMI-A-2","enabled":true,"position":{"x":1920,"y":0},"transform":"90","modes":[{"width":1920,"height":1080,"current":true}]},
	{"name":"DP-1","enabled":false,"position":{"x":0,"y":0},"modes":[]}]`
	ms := ParseWlrRandr([]byte(out))
	if len(ms) != 2 || ms[1].Width != 1080 || ms[1].Height != 1920 {
		t.Fatalf("rotated output must swap w/h: %+v", ms)
	}
}

func TestParseMonitorList(t *testing.T) {
	ms := ParseMonitorList("1920x1080+1920+0, 1920x1080+0+0, junk")
	SortMonitors(ms)
	if len(ms) != 2 || ms[0].X != 0 || ms[1].X != 1920 {
		t.Fatalf("%+v", ms)
	}
}

func TestPlace(t *testing.T) {
	mons := []Monitor{{X: 0, Width: 1920, Height: 1080}, {X: 1920, Width: 1920, Height: 1080}, {X: 3840, Width: 1920, Height: 1080}}
	two := 2
	screens := []ScreenState{{ID: "b", Col: 1}, {ID: "a", Col: 0}, {ID: "pinned", Col: 2, Monitor: &two}, {ID: "extra", Row: 1}}
	ps := Place(screens, mons)
	got := map[string]int{}
	for _, p := range ps {
		got[p.Screen.ID] = p.Monitor.X
	}
	if got["a"] != 0 || got["b"] != 1920 || got["pinned"] != 3840 {
		t.Fatalf("placement %+v", got)
	}
	if _, ok := got["extra"]; ok || len(ps) != 3 {
		t.Fatal("more screens than monitors: the extra one isn't opened")
	}
	if one := Place(screens, nil); len(one) != 1 || one[0].Monitor != nil || one[0].Screen.ID != "a" {
		t.Fatalf("no monitor info: the first screen, full screen: %+v", one)
	}
}

func TestWallScreensURLsAndArgs(t *testing.T) {
	w := NewWall(&Browser{Disabled: true}, "/state")
	w.Screens("https://zc8.example/d", "zk1_tok", "", []ScreenState{{ID: "s1"}, {ID: "s2", Col: 1}}, []Monitor{{X: 0, Width: 1920, Height: 1080}, {X: 1920, Width: 1080, Height: 1920}}, false)
	if len(w.windows) != 2 || w.urls["s1"] != "https://zc8.example/d/s1#token=zk1_tok" {
		t.Fatalf("windows %v urls %v", len(w.windows), w.urls)
	}
	args := strings.Join(w.windows["s2"].Extra, " ")
	if !strings.Contains(args, "--window-position=1920,0") || !strings.Contains(args, "--window-size=1080,1920") || !strings.Contains(args, "--user-data-dir=/state/browser/s2") {
		t.Fatalf("s2 args: %s", args)
	}
	// The wall changes: s2 removed -> its window closes.
	w.Screens("https://zc8.example/d", "zk1_tok", "", []ScreenState{{ID: "s1"}}, []Monitor{{X: 0, Width: 1920, Height: 1080}}, false)
	if _, ok := w.windows["s2"]; ok || !slices.Contains([]int{1}, len(w.windows)) {
		t.Fatalf("s2 should be closed: %v", w.windows)
	}
}

// D72: during a takeover every window shows the takeover URL, keeping its monitor; cleared, back to the screens.
func TestWallTakeover(t *testing.T) {
	w := NewWall(&Browser{Disabled: true}, "/state")
	screens := []ScreenState{{ID: "s1"}, {ID: "s2", Col: 1}}
	mons := []Monitor{{X: 0, Width: 1920, Height: 1080}, {X: 1920, Width: 1920, Height: 1080}}
	w.Screens("https://zc8.example/d", "zk1_tok", "https://live.example/event", screens, mons, false)
	if w.urls["s1"] != "https://live.example/event" || w.urls["s2"] != "https://live.example/event" {
		t.Fatalf("takeover urls %v", w.urls)
	}
	if !strings.Contains(strings.Join(w.windows["s2"].Extra, " "), "--window-position=1920,0") {
		t.Fatal("takeover window lost its monitor")
	}
	w.Screens("https://zc8.example/d", "zk1_tok", "", screens, mons, false)
	if w.urls["s1"] != "https://zc8.example/d/s1#token=zk1_tok" {
		t.Fatalf("not back to normal: %v", w.urls)
	}
	// no screens configured yet: the single waiting window takes it over too
	w2 := NewWall(&Browser{Disabled: true}, "/state")
	w2.Screens("https://zc8.example/d", "zk1_tok", "https://live.example/event", nil, nil, false)
	if w2.urls[""] != "https://live.example/event" {
		t.Fatalf("waiting window: %v", w2.urls)
	}
}
