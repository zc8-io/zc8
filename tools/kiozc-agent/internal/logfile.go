package internal

import (
	"os"
	"sync"
)

// LogFile: an append-only log that keeps itself small (one previous file, .1) -- for macOS and
// Windows, where nothing like journald rotates the agent's output.
type LogFile struct {
	Path string
	Max  int64

	mu   sync.Mutex
	f    *os.File
	size int64
}

func OpenLogFile(path string, max int64) (*LogFile, error) {
	l := &LogFile{Path: path, Max: max}
	return l, l.open()
}

func (l *LogFile) open() error {
	f, err := os.OpenFile(l.Path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return err
	}
	st, _ := f.Stat()
	l.f, l.size = f, 0
	if st != nil {
		l.size = st.Size()
	}
	return nil
}

func (l *LogFile) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.size+int64(len(p)) > l.Max {
		_ = l.f.Close()
		_ = os.Rename(l.Path, l.Path+".1")
		if err := l.open(); err != nil {
			return 0, err
		}
	}
	n, err := l.f.Write(p)
	l.size += int64(n)
	return n, err
}
