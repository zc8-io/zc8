package main

import (
	"context"
	"io"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"
)

// Against a real camera, only when asked: CAM_HOST=10.0.0.5 CAM_USER=admin CAM_PASS=... go test -run Live
func TestLiveCamera(t *testing.T) {
	host := os.Getenv("CAM_HOST")
	if host == "" {
		t.Skip("CAM_HOST not set")
	}
	ctx := context.Background()
	if !rtspAlive(ctx, host, 554) {
		t.Fatal("RTSP check failed")
	}
	if rtspAlive(ctx, "192.0.2.1", 554) { // TEST-NET-1: nothing there
		t.Fatal("RTSP check passed for nothing")
	}
	cctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	res, err := digestDo(cctx, &http.Client{}, "http://"+host+"/cgi-bin/magicBox.cgi?action=getDeviceType", os.Getenv("CAM_USER"), os.Getenv("CAM_PASS"))
	if err != nil {
		t.Fatal(err)
	}
	b, _ := io.ReadAll(res.Body)
	res.Body.Close()
	if res.StatusCode != 200 || !strings.HasPrefix(string(b), "type=") {
		t.Fatalf("digest login: %d %q", res.StatusCode, b)
	}
	t.Logf("device: %s", strings.TrimSpace(string(b)))
}
