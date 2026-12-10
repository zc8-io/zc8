package main

// The site's containers through the Docker Engine API on its socket (DOCKER_SOCK, default
// /var/run/docker.sock) -- the compose project COMPOSE_PROJECT only. `docker compose up` itself runs the
// docker CLI (the image is built on docker:cli) so the site's own compose files stay the source of truth.

import (
	"bufio"
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
)

type docker struct {
	log     *slog.Logger
	client  *http.Client
	project string
	ok      bool
}

type component struct {
	Name    string `json:"name"`
	Service string `json:"service,omitempty"`
	ID      string `json:"-"`
	Image   string `json:"image,omitempty"`
	Version string `json:"version,omitempty"`
	State   string `json:"state,omitempty"`
	Health  string `json:"health,omitempty"`
}

func newDocker(log *slog.Logger) *docker {
	sock := env("DOCKER_SOCK", "/var/run/docker.sock")
	d := &docker{log: log, project: env("COMPOSE_PROJECT", ""), client: &http.Client{
		Timeout: 10 * time.Minute,
		Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", sock)
		}},
	}}
	if d.project == "" {
		log.Warn("COMPOSE_PROJECT not set: no container status, restarts or updates")
		return d
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if _, err := d.do(ctx, http.MethodGet, "/_ping", nil); err != nil {
		log.Warn("docker socket unreachable: no container status, restarts or updates", "err", err)
		return d
	}
	d.ok = true
	return d
}

func (d *docker) do(ctx context.Context, method, path string, q url.Values) (*http.Response, error) {
	u := "http://docker" + path
	if q != nil {
		u += "?" + q.Encode()
	}
	req, _ := http.NewRequestWithContext(ctx, method, u, nil)
	res, err := d.client.Do(req)
	if err != nil {
		return nil, err
	}
	if res.StatusCode >= 300 {
		b, _ := io.ReadAll(io.LimitReader(res.Body, 4096))
		res.Body.Close()
		return nil, fmt.Errorf("docker %s %s: %d %s", method, path, res.StatusCode, strings.TrimSpace(string(b)))
	}
	return res, nil
}

// components: the project's containers, one entry each.
func (d *docker) components() []component {
	if !d.ok {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	filters, _ := json.Marshal(map[string][]string{"label": {"com.docker.compose.project=" + d.project}})
	res, err := d.do(ctx, http.MethodGet, "/containers/json", url.Values{"all": {"1"}, "filters": {string(filters)}})
	if err != nil {
		d.log.Warn("containers", "err", err)
		return nil
	}
	defer res.Body.Close()
	var list []struct {
		ID     string
		Names  []string
		Image  string
		State  string
		Status string
		Labels map[string]string
	}
	if err := json.NewDecoder(res.Body).Decode(&list); err != nil {
		return nil
	}
	out := make([]component, 0, len(list))
	for _, c := range list {
		health := ""
		switch {
		case strings.Contains(c.Status, "(healthy)"):
			health = "healthy"
		case strings.Contains(c.Status, "(unhealthy)"):
			health = "unhealthy"
		case strings.Contains(c.Status, "(health: starting)"):
			health = "starting"
		}
		name := strings.TrimPrefix(firstOr(c.Names, c.ID[:12]), "/")
		out = append(out, component{Name: name, Service: c.Labels["com.docker.compose.service"], ID: c.ID, Image: c.Image, Version: c.Labels["org.opencontainers.image.version"], State: c.State, Health: health})
	}
	return out
}

func firstOr(xs []string, def string) string {
	if len(xs) > 0 {
		return xs[0]
	}
	return def
}

func (d *docker) byService(service string) []component {
	var out []component
	for _, c := range d.components() {
		if c.Service == service {
			out = append(out, c)
		}
	}
	return out
}

func (d *docker) restart(ctx context.Context, id string) error {
	res, err := d.do(ctx, http.MethodPost, "/containers/"+id+"/restart", url.Values{"t": {"20"}})
	if err == nil {
		res.Body.Close()
	}
	return err
}

// logs: the last n lines of a container (stdout+stderr, demultiplexed).
func (d *docker) logs(ctx context.Context, id string, n int) (string, error) {
	res, err := d.do(ctx, http.MethodGet, "/containers/"+id+"/logs", url.Values{"stdout": {"1"}, "stderr": {"1"}, "tail": {fmt.Sprint(n)}, "timestamps": {"1"}})
	if err != nil {
		return "", err
	}
	defer res.Body.Close()
	var b strings.Builder
	r := bufio.NewReader(io.LimitReader(res.Body, 1<<20))
	hdr := make([]byte, 8)
	for {
		if _, err := io.ReadFull(r, hdr); err != nil {
			break
		}
		if hdr[0] > 2 { // a TTY container: no multiplexing headers
			b.Write(hdr)
			rest, _ := io.ReadAll(r)
			b.Write(rest)
			break
		}
		size := binary.BigEndian.Uint32(hdr[4:])
		if _, err := io.CopyN(&b, r, int64(size)); err != nil {
			break
		}
	}
	return b.String(), nil
}

// pull one image by its digest reference; the progress stream reports errors inline.
func (d *docker) pull(ctx context.Context, ref string) error {
	res, err := d.do(ctx, http.MethodPost, "/images/create", url.Values{"fromImage": {ref}})
	if err != nil {
		return err
	}
	defer res.Body.Close()
	dec := json.NewDecoder(res.Body)
	for {
		var m struct {
			Error string `json:"error"`
		}
		if err := dec.Decode(&m); err == io.EOF {
			return nil
		} else if err != nil {
			return err
		}
		if m.Error != "" {
			return fmt.Errorf("pull %s: %s", ref, m.Error)
		}
	}
}
