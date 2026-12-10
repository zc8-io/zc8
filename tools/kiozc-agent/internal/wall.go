package internal

import (
	"fmt"
	"log"
	"path/filepath"
	"sort"
	"strings"
	"sync"
)

// ScreenState is one screen of this player as the platform describes it (desired state / REST).
type ScreenState struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Col     int    `json:"col"`
	Row     int    `json:"row"`
	Monitor *int   `json:"monitor"`
}

// Placement: which screen opens on which monitor.
type Placement struct {
	Screen  ScreenState
	Monitor *Monitor // nil = no geometry known: a plain full-screen window
}

// Place maps screens to monitors (DECISIONS.md D49): a screen with an explicit physical output
// takes that monitor; the rest take the remaining monitors in wall order (row, then column)
// against monitor order (top-left to bottom-right). Screens beyond the monitors aren't opened.
func Place(screens []ScreenState, monitors []Monitor) []Placement {
	list := append([]ScreenState(nil), screens...)
	sort.SliceStable(list, func(i, j int) bool {
		if list[i].Row != list[j].Row {
			return list[i].Row < list[j].Row
		}
		return list[i].Col < list[j].Col
	})
	if len(monitors) == 0 {
		if len(list) == 0 {
			return nil
		}
		return []Placement{{Screen: list[0]}} // one screen, full screen
	}
	used := make([]bool, len(monitors))
	out := make([]Placement, 0, len(list))
	var rest []ScreenState
	for _, s := range list {
		if s.Monitor != nil && *s.Monitor >= 0 && *s.Monitor < len(monitors) && !used[*s.Monitor] {
			used[*s.Monitor] = true
			m := monitors[*s.Monitor]
			out = append(out, Placement{Screen: s, Monitor: &m})
		} else {
			rest = append(rest, s)
		}
	}
	for _, s := range rest {
		for i := range monitors {
			if !used[i] {
				used[i] = true
				m := monitors[i]
				out = append(out, Placement{Screen: s, Monitor: &m})
				break
			}
		}
	}
	return out
}

// Wall keeps one kiosk browser per placed screen, each its own Chromium profile (a separate
// process, so each window can be positioned) on its monitor.
type Wall struct {
	Base     *Browser // binary, extra args, disabled -- the template every window copies
	StateDir string

	mu      sync.Mutex
	windows map[string]*Browser // screen id (or "" for the pairing / single window)
	urls    map[string]string
}

func NewWall(base *Browser, stateDir string) *Wall {
	return &Wall{Base: base, StateDir: stateDir, windows: map[string]*Browser{}, urls: map[string]string{}}
}

func windowArgs(stateDir, key string, m *Monitor) []string {
	if key == "" {
		key = "main"
	}
	args := []string{"--user-data-dir=" + filepath.Join(stateDir, "browser", key)}
	if m != nil {
		args = append(args, fmt.Sprintf("--window-position=%d,%d", m.X, m.Y), fmt.Sprintf("--window-size=%d,%d", m.Width, m.Height))
	}
	return args
}

// Show puts exactly these windows on screen (key -> url, monitor); others are closed.
func (w *Wall) Show(want map[string]struct {
	URL     string
	Monitor *Monitor
}, force bool) {
	w.mu.Lock()
	defer w.mu.Unlock()
	for key, b := range w.windows {
		if _, ok := want[key]; !ok {
			b.Stop()
			delete(w.windows, key)
			delete(w.urls, key)
		}
	}
	for key, v := range want {
		b, ok := w.windows[key]
		if !ok {
			b = w.Base.Window(windowArgs(w.StateDir, key, v.Monitor))
			w.windows[key] = b
		}
		w.urls[key] = v.URL
		b.Show(v.URL, force)
	}
}

// Single: one full-screen window (pairing).
func (w *Wall) Single(url string) {
	w.Show(map[string]struct {
		URL     string
		Monitor *Monitor
	}{"": {URL: url}}, false)
}

// Screens: one window per placed screen at {base}/{screen}#token=... -- or, during a takeover (D72), every
// window on the takeover URL itself until it is cleared.
func (w *Wall) Screens(base, token, takeover string, screens []ScreenState, monitors []Monitor, force bool) {
	want := map[string]struct {
		URL     string
		Monitor *Monitor
	}{}
	ps := Place(screens, monitors)
	for _, p := range ps {
		want[p.Screen.ID] = struct {
			URL     string
			Monitor *Monitor
		}{URL: strings.TrimRight(base, "/") + "/" + p.Screen.ID + "#token=" + token, Monitor: p.Monitor}
		if takeover != "" {
			v := want[p.Screen.ID]
			v.URL = takeover
			want[p.Screen.ID] = v
		}
	}
	if len(ps) == 0 { // no screens configured yet: the player's first screen / waiting page
		want[""] = struct {
			URL     string
			Monitor *Monitor
		}{URL: strings.TrimRight(base, "/") + "#token=" + token}
		if takeover != "" {
			want[""] = struct {
				URL     string
				Monitor *Monitor
			}{URL: takeover}
		}
	}
	if len(screens) > len(ps) {
		log.Printf("[wall] %d screens configured, %d monitors: %d not shown", len(screens), len(monitors), len(screens)-len(ps))
	}
	w.Show(want, force)
}

func (w *Wall) Reload() {
	w.mu.Lock()
	defer w.mu.Unlock()
	for key, b := range w.windows {
		b.Show(w.urls[key], true)
	}
}

func (w *Wall) Running() (running, total int) {
	w.mu.Lock()
	defer w.mu.Unlock()
	for _, b := range w.windows {
		total++
		if b.Running() {
			running++
		}
	}
	return
}

func (w *Wall) Restarts() int64 {
	w.mu.Lock()
	defer w.mu.Unlock()
	var n int64
	for _, b := range w.windows {
		n += b.Restarts.Load()
	}
	return n
}

func (w *Wall) Stop() {
	w.mu.Lock()
	defer w.mu.Unlock()
	for key, b := range w.windows {
		b.Stop()
		delete(w.windows, key)
	}
}
