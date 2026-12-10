package main

import (
	"strings"
	"testing"
)

func TestAggregateDropsIDs(t *testing.T) {
	in := `# HELP paths x
paths{name="cam/0192aaaa",state="ready"} 1
paths{name="cam/0192bbbb",state="ready"} 1
paths{name="cam/0192cccc",state="notReady"} 1
paths_bytes_sent{name="cam/0192aaaa",state="ready"} 100
paths_bytes_sent{name="cam/0192bbbb",state="ready"} 50
webrtc_sessions{id="s1",remoteAddr="1.2.3.4:5",state="read",path="cam/x,y"} 1 1700000000
webrtc_sessions{id="s2",remoteAddr="1.2.3.5:5",state="read"} 1
rtsp_conns 3
`
	got := strings.Join(aggregate(strings.NewReader(in)), "\n")
	want := strings.Join([]string{
		`mediamtx_paths_bytes_sent{state="ready"} 150`,
		`mediamtx_paths{state="notReady"} 1`,
		`mediamtx_paths{state="ready"} 2`,
		`mediamtx_rtsp_conns 3`,
		`mediamtx_webrtc_sessions{state="read"} 2`,
	}, "\n")
	if got != want {
		t.Fatalf("got\n%s\nwant\n%s", got, want)
	}
	for _, bad := range []string{"cam/", "remoteAddr", "id="} {
		if strings.Contains(got, bad) {
			t.Fatalf("leaked %q", bad)
		}
	}
}
