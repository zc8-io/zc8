package main

// discover: which cameras/recorders answer on this agent's network (DECISIONS.md D74; apps/api asks over
// NATS, zcmd.{gw} "discover"). ONVIF WS-Discovery: a Probe for NetworkVideoTransmitter sent to the
// multicast group 239.255.255.250:3702 on every IPv4 interface; devices answer with ProbeMatches
// (their service address and scopes: name, hardware model, sometimes MAC). Read-only, no login.
//
// Multicast only reaches the agent's own network segment: run the agent with host networking (as
// gateway-compose.yaml does) on the cameras' network. Docker Desktop's VM (macOS/Windows) is not on
// the LAN, so discovery finds nothing there.

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/xml"
	"net"
	"net/url"
	"sort"
	"strings"
	"time"

	"golang.org/x/net/ipv4"
)

type found struct {
	IP       string   `json:"ip"`
	XAddrs   []string `json:"xaddrs"`
	Name     string   `json:"name,omitempty"`
	Hardware string   `json:"hardware,omitempty"`
	MAC      string   `json:"mac,omitempty"`
	Location string   `json:"location,omitempty"`
	Scopes   []string `json:"scopes,omitempty"`
	URN      string   `json:"urn,omitempty"`
}

const probeTpl = `<?xml version="1.0" encoding="UTF-8"?>` +
	`<e:Envelope xmlns:e="http://www.w3.org/2003/05/soap-envelope" xmlns:w="http://schemas.xmlsoap.org/ws/2004/08/addressing" xmlns:d="http://schemas.xmlsoap.org/ws/2005/04/discovery" xmlns:dn="http://www.onvif.org/ver10/network/wsdl">` +
	`<e:Header><w:MessageID>uuid:%s</w:MessageID><w:To e:mustUnderstand="true">urn:schemas-xmlsoap-org:ws:2005:04:discovery</w:To>` +
	`<w:Action e:mustUnderstand="true">http://schemas.xmlsoap.org/ws/2005/04/discovery/Probe</w:Action></e:Header>` +
	`<e:Body><d:Probe><d:Types>dn:NetworkVideoTransmitter</d:Types></d:Probe></e:Body></e:Envelope>`

// probeMatches is namespace-agnostic: encoding/xml matches local names when the tag has no namespace.
type probeMatches struct {
	Matches []struct {
		Address string `xml:"EndpointReference>Address"`
		Scopes  string `xml:"Scopes"`
		XAddrs  string `xml:"XAddrs"`
	} `xml:"Body>ProbeMatches>ProbeMatch"`
}

func uuid4() string {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	b[6], b[8] = b[6]&0x0f|0x40, b[8]&0x3f|0x80
	h := hex.EncodeToString(b)
	return h[:8] + "-" + h[8:12] + "-" + h[12:16] + "-" + h[16:20] + "-" + h[20:]
}

// parseMatch turns one ProbeMatches message (from src) into what we report.
func parseMatch(data []byte, src net.IP) []found {
	var pm probeMatches
	if err := xml.Unmarshal(data, &pm); err != nil {
		return nil
	}
	var out []found
	for _, m := range pm.Matches {
		f := found{URN: strings.TrimSpace(m.Address), XAddrs: strings.Fields(m.XAddrs), Scopes: strings.Fields(m.Scopes)}
		for _, x := range f.XAddrs {
			if u, err := url.Parse(x); err == nil && u.Hostname() != "" && net.ParseIP(u.Hostname()).To4() != nil {
				f.IP = u.Hostname()
				break
			}
		}
		if f.IP == "" && src != nil {
			f.IP = src.String()
		}
		for _, s := range f.Scopes {
			const pre = "onvif://www.onvif.org/"
			if !strings.HasPrefix(s, pre) {
				continue
			}
			kv := strings.SplitN(strings.TrimPrefix(s, pre), "/", 2)
			if len(kv) != 2 {
				continue
			}
			v, _ := url.PathUnescape(kv[1])
			switch strings.ToLower(kv[0]) {
			case "name":
				f.Name = v
			case "hardware":
				f.Hardware = v
			case "mac":
				f.MAC = strings.ToLower(v)
			case "location":
				if f.Location == "" {
					f.Location = v
				}
			}
		}
		out = append(out, f)
	}
	return out
}

func discover(ctx context.Context, wait time.Duration) ([]found, error) {
	conn, err := net.ListenPacket("udp4", "0.0.0.0:0")
	if err != nil {
		return nil, err
	}
	defer conn.Close()
	pc := ipv4.NewPacketConn(conn)
	group := &net.UDPAddr{IP: net.IPv4(239, 255, 255, 250), Port: 3702}
	msg := []byte(strings.Replace(probeTpl, "%s", uuid4(), 1))
	ifaces, _ := net.Interfaces()
	sent := 0
	for _, ifi := range ifaces {
		if ifi.Flags&net.FlagUp == 0 || ifi.Flags&net.FlagMulticast == 0 || ifi.Flags&net.FlagLoopback != 0 {
			continue
		}
		if err := pc.SetMulticastInterface(&ifi); err != nil {
			continue
		}
		if _, err := pc.WriteTo(msg, nil, group); err == nil {
			sent++
		}
	}
	if sent == 0 { // no usable interface list (containers): the default route
		if _, err := conn.WriteTo(msg, group); err != nil {
			return nil, err
		}
	}
	byKey := map[string]found{}
	deadline := time.Now().Add(wait)
	if d, ok := ctx.Deadline(); ok && d.Before(deadline) {
		deadline = d
	}
	buf := make([]byte, 64<<10)
	for {
		_ = conn.SetReadDeadline(deadline)
		n, src, err := conn.ReadFrom(buf)
		if err != nil {
			break // deadline
		}
		var ip net.IP
		if a, ok := src.(*net.UDPAddr); ok {
			ip = a.IP
		}
		for _, f := range parseMatch(buf[:n], ip) {
			k := f.URN
			if k == "" {
				k = f.IP
			}
			byKey[k] = f
		}
	}
	out := make([]found, 0, len(byKey))
	for _, f := range byKey {
		out = append(out, f)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].IP < out[j].IP })
	return out, nil
}
