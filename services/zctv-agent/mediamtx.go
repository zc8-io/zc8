package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"sort"
	"strings"
	"sync"
)

// Path is what apps/api wants MediaMTX to serve (one camera).
type Path struct {
	Name           string `json:"name"`
	Source         string `json:"source"`
	SourceOnDemand bool   `json:"sourceOnDemand"`
	RTSPTransport  string `json:"rtspTransport"`
}

// PathState is reported back to apps/api (no sources, no secrets).
type PathState struct {
	Name    string `json:"name"`
	Ready   bool   `json:"ready"`
	Readers int    `json:"readers"`
}

// mtx talks to MediaMTX's control API (v3) on localhost.
type mtx struct {
	base   string
	client *http.Client
}

func (m mtx) do(ctx context.Context, method, path string, body any, out any) error {
	var rd io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		rd = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, m.base+path, rd)
	if err != nil {
		return err
	}
	if body != nil {
		req.Header.Set("content-type", "application/json")
	}
	res, err := m.client.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode >= 300 {
		b, _ := io.ReadAll(io.LimitReader(res.Body, 300))
		return fmt.Errorf("mediamtx %s %s: %d %s", method, path, res.StatusCode, strings.TrimSpace(string(b)))
	}
	if out != nil {
		return json.NewDecoder(res.Body).Decode(out)
	}
	return nil
}

func (m mtx) version(ctx context.Context) string {
	var info struct {
		Version string `json:"version"`
	}
	if err := m.do(ctx, "GET", "/v3/info", nil, &info); err != nil {
		return ""
	}
	return info.Version
}

// reconcile makes MediaMTX's cam/* paths exactly `want`. Paths outside cam/ (e.g. pub/*) are left alone.
// Path changes through the control API live in memory, so this runs after every sync: a restarted
// MediaMTX gets its paths back within one long-poll.
func (m mtx) reconcile(ctx context.Context, want []Path) (added, updated, removed int, err error) {
	have := map[string]Path{}
	for page := 0; ; page++ {
		var r struct {
			PageCount int    `json:"pageCount"`
			Items     []Path `json:"items"`
		}
		if err = m.do(ctx, "GET", fmt.Sprintf("/v3/config/paths/list?itemsPerPage=500&page=%d", page), nil, &r); err != nil {
			return
		}
		for _, p := range r.Items {
			if strings.HasPrefix(p.Name, "cam/") {
				have[p.Name] = p
			}
		}
		if page+1 >= r.PageCount {
			break
		}
	}
	wanted := map[string]bool{}
	for _, p := range want {
		if !strings.HasPrefix(p.Name, "cam/") {
			continue
		}
		wanted[p.Name] = true
		body := map[string]any{"source": p.Source, "sourceOnDemand": p.SourceOnDemand, "rtspTransport": p.RTSPTransport}
		cur, ok := have[p.Name]
		switch {
		case !ok:
			if err = m.do(ctx, "POST", "/v3/config/paths/add/"+p.Name, body, nil); err != nil {
				return
			}
			added++
		case cur.Source != p.Source || cur.SourceOnDemand != p.SourceOnDemand || cur.RTSPTransport != p.RTSPTransport:
			if err = m.do(ctx, "PATCH", "/v3/config/paths/patch/"+p.Name, body, nil); err != nil {
				return
			}
			updated++
		}
	}
	for name := range have {
		if !wanted[name] {
			if err = m.do(ctx, "DELETE", "/v3/config/paths/delete/"+name, nil, nil); err != nil {
				return
			}
			removed++
		}
	}
	return
}

// states: which paths are live and how many viewers each has.
func (m mtx) states(ctx context.Context) []PathState {
	var r struct {
		Items []struct {
			Name    string            `json:"name"`
			Ready   bool              `json:"ready"`
			Readers []json.RawMessage `json:"readers"`
		} `json:"items"`
	}
	if err := m.do(ctx, "GET", "/v3/paths/list?itemsPerPage=1000", nil, &r); err != nil {
		return nil
	}
	out := make([]PathState, 0, len(r.Items))
	for _, p := range r.Items {
		out = append(out, PathState{Name: p.Name, Ready: p.Ready, Readers: len(p.Readers)})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out
}

// applyGlobal makes MediaMTX's global settings match `want` (only the keys given; D74/D77): zc8's public
// addresses (webrtcAdditionalHosts), the allowlisted settings set in zc8 (apps/api src/media/mediamtx-
// settings.ts) and the log file. Changing some settings reloads a MediaMTX listener, so only the keys whose
// value differs are patched. Control-API changes live in memory: this runs after every reconcile, so a
// restarted MediaMTX gets them back. Returns the keys it changed.
func (m mtx) applyGlobal(ctx context.Context, want map[string]any) ([]string, error) {
	if len(want) == 0 {
		return nil, nil
	}
	var cur map[string]json.RawMessage
	if err := m.do(ctx, "GET", "/v3/config/global/get", nil, &cur); err != nil {
		return nil, err
	}
	patch := map[string]any{}
	originals.mu.Lock()
	defer originals.mu.Unlock()
	for k, v := range want {
		b, _ := json.Marshal(v)
		if c, ok := cur[k]; !ok || !jsonEqual(c, b) {
			patch[k] = v
			if _, seen := originals.v[k]; !seen && ok {
				originals.v[k] = c // MediaMTX's own value, to put back when zc8 drops the setting
			}
		}
	}
	// settings zc8 no longer sets: back to what MediaMTX had before we changed them
	for k, orig := range originals.v {
		if _, still := want[k]; still {
			continue
		}
		if c, ok := cur[k]; !ok || !jsonEqual(c, orig) {
			patch[k] = orig
		}
		delete(originals.v, k)
	}
	if len(patch) == 0 {
		return nil, nil
	}
	keys := make([]string, 0, len(patch))
	for k := range patch {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys, m.do(ctx, "PATCH", "/v3/config/global/patch", patch, nil)
}

// originals: MediaMTX's values before applyGlobal changed them (this process's lifetime).
var originals = struct {
	mu sync.Mutex
	v  map[string]json.RawMessage
}{v: map[string]json.RawMessage{}}

func jsonEqual(a, b []byte) bool {
	var x, y any
	if json.Unmarshal(a, &x) != nil || json.Unmarshal(b, &y) != nil {
		return false
	}
	xa, _ := json.Marshal(x)
	ya, _ := json.Marshal(y)
	return string(xa) == string(ya)
}
