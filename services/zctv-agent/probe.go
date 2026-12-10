package main

// probe: what a camera/recorder says about itself, read by the agent on the cameras' own network
// (DECISIONS.md D74; apps/api asks over NATS, zcmd.{gw} "probe"). Read-only requests. The same reads as
// apps/api's src/cameras/profiles.ts probe(), which stays as the fallback when no agent answers.
//
// Profile "dahua" (Intelbras/Dahua): /cgi-bin/magicBox.cgi + configManager.cgi, HTTP digest.

import (
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"
)

type probeArgs struct {
	Profile  string `json:"profile"`
	Host     string `json:"host"`
	HTTPPort int    `json:"httpPort"`
	Username string `json:"username"`
	Password string `json:"password"`
}

type deviceInfo struct {
	Model     string `json:"model,omitempty"`
	Vendor    string `json:"vendor,omitempty"`
	Serial    string `json:"serial,omitempty"`
	MAC       string `json:"mac,omitempty"`
	Firmware  string `json:"firmware,omitempty"`
	Channels  int    `json:"channels,omitempty"`
	SubStream *bool  `json:"subStream,omitempty"`
}

type probeError struct {
	msg, code string // code: unreachable | auth | unsupported
}

func (e probeError) Error() string { return e.msg }

// parseKv: Dahua's "key=value" lines; "table.X.Y=v" keeps "X.Y".
func parseKv(text string) map[string]string {
	out := map[string]string{}
	for _, line := range strings.Split(text, "\n") {
		line = strings.TrimRight(line, "\r")
		if i := strings.Index(line, "="); i > 0 {
			out[strings.TrimPrefix(strings.TrimSpace(line[:i]), "table.")] = strings.TrimSpace(line[i+1:])
		}
	}
	return out
}

func hostPort(host string, port int) string {
	return net.JoinHostPort(strings.Trim(host, "[]"), strconv.Itoa(port))
}

func probe(ctx context.Context, a probeArgs) (deviceInfo, error) {
	if a.Profile != "dahua" {
		return deviceInfo{}, probeError{"profile " + a.Profile + " isn't supported by this agent", "unsupported"}
	}
	if a.HTTPPort == 0 {
		a.HTTPPort = 80
	}
	client := &http.Client{Timeout: 6 * time.Second}
	base := "http://" + hostPort(a.Host, a.HTTPPort) + "/cgi-bin/"
	get := func(q string) (map[string]string, error) {
		res, err := digestDo(ctx, client, base+q, a.Username, a.Password)
		if err != nil {
			return nil, probeError{fmt.Sprintf("no answer from %s:%d", a.Host, a.HTTPPort), "unreachable"}
		}
		defer res.Body.Close()
		if res.StatusCode == http.StatusUnauthorized {
			return nil, probeError{"the device refused the username/password", "auth"}
		}
		if res.StatusCode != http.StatusOK {
			return nil, nil
		}
		b, _ := io.ReadAll(io.LimitReader(res.Body, 256<<10))
		return parseKv(string(b)), nil
	}
	sys, err := get("magicBox.cgi?action=getSystemInfo")
	if err != nil {
		return deviceInfo{}, err
	}
	if sys == nil {
		return deviceInfo{}, probeError{"the device doesn't answer the Intelbras/Dahua device API", "unsupported"}
	}
	// the rest is best effort: a missing answer leaves its field empty
	sw, _ := get("magicBox.cgi?action=getSoftwareVersion")
	vendor, _ := get("magicBox.cgi?action=getVendor")
	netc, _ := get("configManager.cgi?action=getConfig&name=Network")
	enc, _ := get("configManager.cgi?action=getConfig&name=Encode")
	info := deviceInfo{Model: sys["deviceType"], Serial: sys["serialNumber"], Vendor: vendor["Vendor"], Firmware: sw["version"]}
	iface := netc["Network.DefaultInterface"]
	if iface == "" {
		iface = "eth0"
	}
	info.MAC = netc["Network."+iface+".PhysicalAddress"]
	// cameras report 0 or 1; recorders their number of video inputs
	if n, err := strconv.Atoi(sys["cameraNum"]); err == nil && n > 0 {
		info.Channels = n
	}
	// a camera can ship with its sub-stream off: RTSP subtype=1 is then a 404
	if v, ok := enc["Encode[0].ExtraFormat[0].VideoEnable"]; ok {
		on := v == "true"
		info.SubStream = &on
	}
	return info, nil
}
