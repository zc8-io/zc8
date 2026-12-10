package internal

import (
	"context"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// Browser keeps one kiosk browser window on screen at a URL, restarting it if it exits or a reload
// command says so. A Chromium-family browser (kiosk mode, one profile per window so each can be
// placed on its monitor, hardware video, autoplay): the `browser` setting picks the binary, else the
// first one installed (FindBrowser); no_browser=1 runs without one (tests, servers).
type Browser struct {
	Bin      string
	Extra    []string
	Disabled bool

	mu       sync.Mutex
	url      string
	cmd      *exec.Cmd
	cancel   context.CancelFunc
	Restarts atomic.Int64
	running  atomic.Bool
}

func NewBrowser() *Browser {
	b := &Browser{Disabled: Setting("no_browser") == "1"}
	b.Bin = Setting("browser")
	if b.Bin == "" {
		b.Bin = FindBrowser()
	}
	if extra := Setting("browser_args"); extra != "" {
		b.Extra = strings.Fields(extra)
	}
	if b.Bin == "" && !b.Disabled {
		log.Printf("[browser] no Chromium, Chrome or Edge found (set the browser setting); running without a browser")
		b.Disabled = true
	}
	return b
}

// FindBrowser: the first Chromium-family browser installed. Chromium first where the OS packages
// it (Raspberry Pi OS, Ubuntu); Chrome, then Edge -- which every Windows 10/11 already has.
func FindBrowser() string {
	var paths []string
	switch runtime.GOOS {
	case "windows":
		for _, root := range []string{os.Getenv("ProgramFiles"), os.Getenv("ProgramFiles(x86)"), os.Getenv("LOCALAPPDATA")} {
			if root == "" {
				continue
			}
			paths = append(paths,
				filepath.Join(root, "Google", "Chrome", "Application", "chrome.exe"),
				filepath.Join(root, "Chromium", "Application", "chrome.exe"),
			)
		}
		for _, root := range []string{os.Getenv("ProgramFiles(x86)"), os.Getenv("ProgramFiles")} {
			if root != "" {
				paths = append(paths, filepath.Join(root, "Microsoft", "Edge", "Application", "msedge.exe"))
			}
		}
	case "darwin":
		home, _ := os.UserHomeDir()
		for _, root := range []string{"/Applications", filepath.Join(home, "Applications")} {
			paths = append(paths,
				filepath.Join(root, "Chromium.app", "Contents", "MacOS", "Chromium"),
				filepath.Join(root, "Google Chrome.app", "Contents", "MacOS", "Google Chrome"),
				filepath.Join(root, "Microsoft Edge.app", "Contents", "MacOS", "Microsoft Edge"),
				filepath.Join(root, "Brave Browser.app", "Contents", "MacOS", "Brave Browser"),
			)
		}
	default:
		for _, c := range []string{"chromium-browser", "chromium", "google-chrome", "google-chrome-stable", "microsoft-edge", "brave-browser"} {
			if p, err := exec.LookPath(c); err == nil {
				return p
			}
		}
		paths = []string{"/snap/bin/chromium"}
	}
	for _, p := range paths {
		if st, err := os.Stat(p); err == nil && !st.IsDir() {
			return p
		}
	}
	return ""
}

func (b *Browser) Running() bool { return b.running.Load() }

// Window: a browser like this one with extra per-window arguments (its own profile, position and
// size -- wall.go).
func (b *Browser) Window(args []string) *Browser {
	return &Browser{Bin: b.Bin, Extra: append(append([]string(nil), b.Extra...), args...), Disabled: b.Disabled}
}

// Show navigates (restarts the kiosk) to url; same url = no-op unless force.
func (b *Browser) Show(url string, force bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if !force && url == b.url && b.cmd != nil {
		return
	}
	b.url = url
	if b.Disabled {
		log.Printf("[browser] (disabled) would show %s %s", redact(url), strings.Join(b.Extra, " "))
		return
	}
	if b.cancel != nil {
		b.cancel()
	}
	ctx, cancel := context.WithCancel(context.Background())
	b.cancel = cancel
	go b.supervise(ctx, url)
}

func (b *Browser) supervise(ctx context.Context, url string) {
	backoff := 2 * time.Second
	for ctx.Err() == nil {
		args := append([]string{"--kiosk", "--no-first-run", "--no-default-browser-check", "--noerrdialogs", "--disable-infobars", "--disable-session-crashed-bubble", "--disable-features=Translate", "--check-for-update-interval=31536000", "--autoplay-policy=no-user-gesture-required"}, b.Extra...)
		findSession() // Linux: the desktop session's display, if the service started before it
		cmd := exec.CommandContext(ctx, b.Bin, append(args, url)...)
		hideConsole(cmd)
		b.mu.Lock()
		b.cmd = cmd
		b.mu.Unlock()
		start := time.Now()
		b.running.Store(true)
		err := cmd.Run()
		b.running.Store(false)
		if ctx.Err() != nil {
			return
		}
		b.Restarts.Add(1)
		log.Printf("[browser] exited (%v) after %s; restarting", err, time.Since(start).Round(time.Second))
		if time.Since(start) > time.Minute {
			backoff = 2 * time.Second
		}
		time.Sleep(backoff)
		if backoff < time.Minute {
			backoff *= 2
		}
	}
}

func (b *Browser) Stop() {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.cancel != nil {
		b.cancel()
	}
}

// The player URL carries the display token in its fragment (never sent to a server); keep it out
// of logs.
func redact(url string) string {
	if i := strings.Index(url, "#"); i >= 0 {
		return url[:i] + "#…"
	}
	return url
}
