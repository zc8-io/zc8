package internal

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestLogFileKeepsOnePreviousFile(t *testing.T) {
	p := filepath.Join(t.TempDir(), "agent.log")
	l, err := OpenLogFile(p, 100)
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 10; i++ {
		_, _ = l.Write([]byte(strings.Repeat("x", 30) + "\n"))
	}
	cur, _ := os.Stat(p)
	prev, err := os.Stat(p + ".1")
	if err != nil || cur.Size() > 100 || prev.Size() > 100 {
		t.Fatalf("cur %d prev %v err %v", cur.Size(), prev, err)
	}
}
