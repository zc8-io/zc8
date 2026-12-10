package internal

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"
)

// API: the few apps/api endpoints the agent uses -- pairing (same flow as the /d page) and the
// NATS bootstrap. Everything else goes over NATS.
type API struct {
	Base string
	HTTP *http.Client
}

var ErrRevoked = errors.New("display token revoked or unpaired")

type Pairing struct {
	ID     string `json:"id"`
	Code   string `json:"code"`
	Secret string `json:"secret"`
}

type Bootstrap struct {
	Display string  `json:"display"`
	Org     string  `json:"org"`
	OrgSlug string  `json:"orgSlug"`
	NATSURL *string `json:"natsUrl"`
	// Zero-permission sentinel creds: they route the connection to the auth callout, where the
	// display token decides the permissions (same creds browsers get).
	SentinelCreds *string `json:"sentinelCreds"`
	PlayerURL     string  `json:"playerUrl"`
}

func (a API) client() *http.Client {
	if a.HTTP != nil {
		return a.HTTP
	}
	return &http.Client{Timeout: 15 * time.Second}
}

func (a API) url(p string) string { return strings.TrimRight(a.Base, "/") + p }

// PairingInfo: what this player tells the platform when it asks for a code -- its monitors become
// its screens when it's paired (DECISIONS.md D49).
type PairingInfo struct {
	Monitors []Monitor `json:"monitors,omitempty"`
	Hostname string    `json:"hostname,omitempty"`
	Agent    string    `json:"agent,omitempty"`
}

func (a API) StartPairing(info PairingInfo) (Pairing, error) {
	var p Pairing
	body, _ := json.Marshal(info)
	res, err := a.client().Post(a.url("/api/kiosk/pairings"), "application/json", bytes.NewReader(body))
	if err != nil {
		return p, err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusCreated {
		return p, fmt.Errorf("start pairing: HTTP %d", res.StatusCode)
	}
	return p, json.NewDecoder(res.Body).Decode(&p)
}

// PollPairing returns the token once an admin entered the code; "" while pending.
func (a API) PollPairing(p Pairing) (string, error) {
	req, _ := http.NewRequest(http.MethodGet, a.url("/api/kiosk/pairings/"+p.ID), nil)
	req.Header.Set("x-pairing-secret", p.Secret)
	res, err := a.client().Do(req)
	if err != nil {
		return "", err
	}
	defer res.Body.Close()
	switch res.StatusCode {
	case http.StatusOK:
		var r struct {
			Status string `json:"status"`
			Token  string `json:"token"`
		}
		if err := json.NewDecoder(res.Body).Decode(&r); err != nil {
			return "", err
		}
		return r.Token, nil
	case http.StatusGone, http.StatusNotFound:
		return "", errors.New("pairing expired")
	default:
		return "", fmt.Errorf("poll pairing: HTTP %d", res.StatusCode)
	}
}

func (a API) Bootstrap(token string) (Bootstrap, error) {
	var b Bootstrap
	req, _ := http.NewRequest(http.MethodGet, a.url("/api/kiosk/me/agent"), nil)
	req.Header.Set("Authorization", "Bearer "+token)
	res, err := a.client().Do(req)
	if err != nil {
		return b, err
	}
	defer res.Body.Close()
	if res.StatusCode == http.StatusUnauthorized {
		return b, ErrRevoked
	}
	if res.StatusCode != http.StatusOK {
		return b, fmt.Errorf("bootstrap: HTTP %d", res.StatusCode)
	}
	return b, json.NewDecoder(res.Body).Decode(&b)
}

// Screens: this player's screens (GET /api/kiosk/me/screens) -- works without NATS too.
func (a API) Screens(token string) ([]ScreenState, error) {
	req, _ := http.NewRequest(http.MethodGet, a.url("/api/kiosk/me/screens"), nil)
	req.Header.Set("Authorization", "Bearer "+token)
	res, err := a.client().Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	if res.StatusCode == http.StatusUnauthorized {
		return nil, ErrRevoked
	}
	if res.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("screens: HTTP %d", res.StatusCode)
	}
	var r struct {
		Screens []ScreenState `json:"screens"`
	}
	return r.Screens, json.NewDecoder(res.Body).Decode(&r)
}
