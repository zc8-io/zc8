package main

// Logs zc8 can read remotely (DECISIONS.md D77; command "logs"): the agent's own recent lines, kept in
// memory, and MediaMTX's -- where camera errors show ("[RTSP source] bad status code: 404"). MediaMTX
// writes its log to a file the agent can read when both share a directory (MEDIAMTX_LOG_FILE, e.g.
// /logs/mediamtx.log on a small shared volume): the agent creates the file, asks MediaMTX (control
// API) to log there too, tails it into memory and truncates it when it grows. Without the variable only
// the agent's own lines are available. Credentials in RTSP URLs are masked before anything leaves.

import (
	"bytes"
	"context"
	"io"
	"log/slog"
	"os"
	"regexp"
	"strings"
	"sync"
	"time"
)

const ringSize = 2000

type ring struct {
	mu    sync.Mutex
	lines []string
	next  int
	full  bool
}

func newRing() *ring { return &ring{lines: make([]string, ringSize)} }

// add keeps one line, credentials masked (whatever wrote it).
func (r *ring) add(line string) {
	line = mask(line)
	r.mu.Lock()
	r.lines[r.next] = line
	r.next = (r.next + 1) % ringSize
	if r.next == 0 {
		r.full = true
	}
	r.mu.Unlock()
}

// last n lines (oldest first), optionally only those containing filter (case-insensitive).
func (r *ring) last(n int, filter string) []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	var all []string
	if r.full {
		all = append(append(all, r.lines[r.next:]...), r.lines[:r.next]...)
	} else {
		all = append(all, r.lines[:r.next]...)
	}
	f := strings.ToLower(filter)
	out := make([]string, 0, min(n, len(all)))
	for i := len(all) - 1; i >= 0 && len(out) < n; i-- {
		if f == "" || strings.Contains(strings.ToLower(all[i]), f) {
			out = append(out, all[i])
		}
	}
	for i, j := 0, len(out)-1; i < j; i, j = i+1, j-1 {
		out[i], out[j] = out[j], out[i]
	}
	return out
}

// rtsp://user:pass@host -> rtsp://user:***@host (and any other scheme://user:pass@).
var credRe = regexp.MustCompile(`([a-z][a-z0-9+.-]*://[^/\s:@]+):[^@\s/]*@`)

func mask(s string) string { return credRe.ReplaceAllString(s, "$1:***@") }

// teeWriter: the agent's own log goes to stdout as before and into the ring.
type teeWriter struct {
	out io.Writer
	r   *ring
}

func (t teeWriter) Write(p []byte) (int, error) {
	for _, l := range bytes.Split(bytes.TrimRight(p, "\n"), []byte("\n")) {
		if len(l) > 0 {
			t.r.add(string(l))
		}
	}
	return t.out.Write(p)
}

// tailMediamtx follows MediaMTX's log file into r (every 2 s), truncating it above maxBytes.
func tailMediamtx(ctx context.Context, path string, r *ring, log *slog.Logger) {
	const maxBytes = 8 << 20
	var off int64
	var partial string
	for ctx.Err() == nil {
		sleep(ctx, 2*time.Second)
		f, err := os.Open(path)
		if err != nil {
			continue
		}
		st, _ := f.Stat()
		if st != nil && st.Size() < off { // truncated (by us, or recreated)
			off = 0
		}
		if _, err := f.Seek(off, io.SeekStart); err == nil {
			b, _ := io.ReadAll(io.LimitReader(f, 4<<20))
			off += int64(len(b))
			text := partial + string(b)
			lines := strings.Split(text, "\n")
			partial = lines[len(lines)-1]
			for _, l := range lines[:len(lines)-1] {
				if l = strings.TrimRight(l, "\r"); l != "" {
					r.add(l)
				}
			}
		}
		f.Close()
		if off > maxBytes {
			if err := os.Truncate(path, 0); err == nil {
				off, partial = 0, ""
			} else {
				log.Warn("mediamtx log: can't truncate", "err", err)
			}
		}
	}
}

// prepareLogFile creates MediaMTX's log file (owned by the agent, writable by MediaMTX) so the agent can
// truncate it later. Returns false when the directory isn't there (no shared volume).
func prepareLogFile(path string) bool {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o666)
	if err != nil {
		return false
	}
	_ = f.Chmod(0o666)
	f.Close()
	return true
}
