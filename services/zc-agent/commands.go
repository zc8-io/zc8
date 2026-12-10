package main

// Commands from the SaaS (scmd.{site}, request/reply; queued on the SaaS while the site is offline).

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"time"

	"github.com/nats-io/nats.go"
)

type command struct {
	ID      string         `json:"id"`
	Command string         `json:"command"`
	Args    map[string]any `json:"args"`
}

type reply struct {
	OK    bool   `json:"ok"`
	Error string `json:"error,omitempty"`
	Data  any    `json:"data,omitempty"`
}

var serviceRe = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,62}$`)

func (a *agent) onCommand(m *nats.Msg) {
	var c command
	if err := json.Unmarshal(m.Data, &c); err != nil {
		respond(m, reply{Error: "bad command"})
		return
	}
	a.log.Info("command", "id", c.ID, "command", c.Command)
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 50*time.Second)
		defer cancel()
		respond(m, a.run(ctx, c))
	}()
}

func respond(m *nats.Msg, r reply) {
	b, _ := json.Marshal(r)
	_ = m.Respond(b)
}

func (a *agent) run(ctx context.Context, c command) reply {
	svc, _ := c.Args["service"].(string)
	switch c.Command {
	case "status":
		return reply{OK: true, Data: a.heartbeat()}
	case "resync":
		a.requestConfig()
		return reply{OK: true}
	case "restart":
		if !serviceRe.MatchString(svc) {
			return reply{Error: "args.service: a compose service of this site"}
		}
		if svc == env("ZC_AGENT_SERVICE", "zc-agent") {
			go func() { time.Sleep(time.Second); os.Exit(0) }() // its restart policy brings it back
			return reply{OK: true, Data: "restarting the agent"}
		}
		cs := a.docker.byService(svc)
		if len(cs) == 0 {
			return reply{Error: "no such service on this site"}
		}
		for _, x := range cs {
			if err := a.docker.restart(ctx, x.ID); err != nil {
				return reply{Error: err.Error()}
			}
		}
		return reply{OK: true, Data: fmt.Sprintf("restarted %d container(s)", len(cs))}
	case "logs":
		if !serviceRe.MatchString(svc) {
			return reply{Error: "args.service: a compose service of this site"}
		}
		n := 200
		if v, ok := c.Args["lines"].(float64); ok && v > 0 {
			n = min(int(v), 1000)
		}
		cs := a.docker.byService(svc)
		if len(cs) == 0 {
			return reply{Error: "no such service on this site"}
		}
		out := ""
		for _, x := range cs {
			text, err := a.docker.logs(ctx, x.ID, n)
			if err != nil {
				return reply{Error: err.Error()}
			}
			out += "== " + x.Name + " ==\n" + text
		}
		if len(out) > 60_000 {
			out = out[len(out)-60_000:]
		}
		return reply{OK: true, Data: out}
	case "backup":
		if env("ZC_BACKUP_CMD", "") == "" {
			return reply{Error: "no backup command on this site (ZC_BACKUP_CMD)"}
		}
		// can take longer than a command reply waits: runs on its own; the heartbeat shows the last success
		go func() {
			if out, err := a.backup(context.Background()); err != nil {
				a.log.Warn("backup", "err", err, "out", out)
			}
		}()
		return reply{OK: true, Data: "backup started"}
	}
	return reply{Error: "unknown command " + c.Command}
}

// backup runs ZC_BACKUP_CMD (for example a pg_dump into a mounted backup volume); STATE_DIR/backup.ok marks
// the last success (reported in the heartbeat).
func (a *agent) backup(ctx context.Context) (string, error) {
	cmd := env("ZC_BACKUP_CMD", "")
	if cmd == "" {
		return "", fmt.Errorf("no backup command on this site (ZC_BACKUP_CMD)")
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Minute)
	defer cancel()
	out, err := exec.CommandContext(ctx, "sh", "-c", cmd).CombinedOutput()
	tail := string(out)
	if len(tail) > 4000 {
		tail = tail[len(tail)-4000:]
	}
	if err != nil {
		return tail, fmt.Errorf("backup failed: %w", err)
	}
	_ = os.WriteFile(filepath.Join(a.state, "backup.ok"), []byte(time.Now().UTC().Format(time.RFC3339)), 0o600)
	return tail, nil
}
