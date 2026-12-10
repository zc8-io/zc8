package internal

import (
	"strings"
	"testing"
)

func TestUnitQuotesPathsWithSpaces(t *testing.T) {
	u := unitFile("/home/pi/.local/bin/kiozc-agent", []string{"run", "--state-dir", "/home/pi/my state/kiozc-agent"})
	if !strings.Contains(u, `ExecStart=/home/pi/.local/bin/kiozc-agent run --state-dir "/home/pi/my state/kiozc-agent"`) || !strings.Contains(u, "WantedBy=default.target") {
		t.Fatal(u)
	}
}
