package main

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"net"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// Tokens minted by apps/api (src/media/gateways.ts): "{exp}.{base64url hmac-sha256(key, scope+path+"."+exp)}",
// bound to one path and one action (scope "" = play, "publish:" = publish), valid until exp.
var tokenRe = regexp.MustCompile(`^(\d{9,12})\.([A-Za-z0-9_-]{43})$`)

func verifyToken(key []byte, token, path, scope string, now time.Time) bool {
	if len(key) == 0 {
		return false
	}
	m := tokenRe.FindStringSubmatch(token)
	if m == nil {
		return false
	}
	exp, err := strconv.ParseInt(m[1], 10, 64)
	if err != nil || exp < now.Unix() {
		return false
	}
	mac := hmac.New(sha256.New, key)
	mac.Write([]byte(scope + path + "." + m[1]))
	want := base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
	return hmac.Equal([]byte(want), []byte(m[2]))
}

// DJI Fly (D65) can't carry "?token=": its stream key is in the path, pub/{camera 32 hex}-{key}, with
// key = the first 32 hex of hmac-sha256(gateway key, "rtmp:"+camera) (apps/api rtmpStreamKey).
var pathKeyRe = regexp.MustCompile(`^pub/([0-9a-f]{32})-([0-9a-f]{32})$`)

func verifyPathKey(key []byte, path string) bool {
	if len(key) == 0 {
		return false
	}
	m := pathKeyRe.FindStringSubmatch(path)
	if m == nil {
		return false
	}
	mac := hmac.New(sha256.New, key)
	mac.Write([]byte("rtmp:" + m[1]))
	want := hex.EncodeToString(mac.Sum(nil))[:32]
	return hmac.Equal([]byte(want), []byte(m[2]))
}

// MediaMTX's auth request (authMethod: http).
type authReq struct {
	User     string `json:"user"`
	Password string `json:"password"`
	Token    string `json:"token"`
	IP       string `json:"ip"`
	Action   string `json:"action"`
	Path     string `json:"path"`
	Protocol string `json:"protocol"`
	Query    string `json:"query"`
}

func (r authReq) bearer() string {
	if r.Token != "" {
		return r.Token
	}
	if q, err := url.ParseQuery(r.Query); err == nil && q.Get("token") != "" {
		return q.Get("token")
	}
	return r.Password
}

func loopback(ip string) bool {
	p := net.ParseIP(ip)
	return p != nil && p.IsLoopback()
}

// decide answers MediaMTX: may this request happen?
//
//	read/playback  cam/* and pub/*: a play token for exactly this path; pub/* also from localhost
//	               (a cam/* path relaying a pushed stream: MediaMTX reading itself)
//	publish        pub/* only (cameras that push): a publish token for this path
//	api/metrics    only from this pod/host (the agent itself); MediaMTX binds them to 127.0.0.1 too
func decide(r authReq, key []byte, now time.Time) bool {
	switch r.Action {
	case "read", "playback":
		if !strings.HasPrefix(r.Path, "cam/") && !strings.HasPrefix(r.Path, "pub/") {
			return false
		}
		if strings.HasPrefix(r.Path, "pub/") && loopback(r.IP) {
			return true
		}
		return verifyToken(key, r.bearer(), r.Path, "", now)
	case "publish":
		return strings.HasPrefix(r.Path, "pub/") && (verifyToken(key, r.bearer(), r.Path, "publish:", now) || verifyPathKey(key, r.Path))
	case "api", "metrics":
		return loopback(r.IP)
	default:
		return false
	}
}

// denyReason says why decide refused, for the log -- never the token itself. A publish refused with
// "no token" or "malformed" usually means the client cut the URL (e.g. dropped "?token=..."); with
// "signature" it was minted for another path or by another gateway key.
func denyReason(r authReq, key []byte, now time.Time) string {
	if len(key) == 0 {
		return "no signing key yet (agent has no config)"
	}
	switch r.Action {
	case "read", "playback", "publish":
	default:
		return "action not allowed from " + r.IP
	}
	if !strings.HasPrefix(r.Path, "pub/") && (r.Action == "publish" || !strings.HasPrefix(r.Path, "cam/")) {
		return "path " + strconv.Quote(r.Path) + " isn't a publishable/playable path"
	}
	if r.Action == "publish" && pathKeyRe.MatchString(r.Path) {
		return "stream key in the path doesn't match this camera (old key, or another gateway's)"
	}
	tok := r.bearer()
	if tok == "" {
		keys := []string{}
		if q, err := url.ParseQuery(r.Query); err == nil {
			for k := range q {
				keys = append(keys, k)
			}
		}
		return "no token (query keys: " + strings.Join(keys, ",") + "; user set: " + strconv.FormatBool(r.User != "") + ")"
	}
	m := tokenRe.FindStringSubmatch(tok)
	if m == nil {
		return "token malformed (length " + strconv.Itoa(len(tok)) + ", want {exp}.{43 chars})"
	}
	if exp, _ := strconv.ParseInt(m[1], 10, 64); exp < now.Unix() {
		return "token expired " + time.Unix(exp, 0).UTC().Format(time.RFC3339)
	}
	return "signature doesn't match path " + strconv.Quote(r.Path) + " for " + r.Action
}
