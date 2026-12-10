// kiozc-agent (DECISIONS.md D34, D49): runs on the PC / Mac / Raspberry Pi driving a TV or videowall.
//
//  1. No token yet: opens the browser full-screen on zc8's pairing page -- a 6-digit code and its QR
//     (scan it, or type it in zc8 → Displays → Pair a player); its monitors become its screens.
//
//  2. Keeps one Chromium-family kiosk window per screen on its monitor at /d/{screen}, placed again
//     when the wall changes in zc8.
//
//  3. Connects to NATS with the player's own token: heartbeat every 15 s, desired state pushed by
//     the platform, commands (reload, reboot, screen on/off, screenshot, status).
//
//     kiozc-agent install --api https://zc8.example.com   copy itself, save the settings, start with the session
//     kiozc-agent run                                  the agent itself (what the service runs)
//     kiozc-agent status | uninstall [--purge] | version
//
// Settings: README.md (environment KIOZC_*, or config.json in the state directory).
package main

import (
	"context"
	"flag"
	"fmt"
	"io"
	"log"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"

	agent "github.com/zc8-io/zc8/tools/kiozc-agent/internal"
)

const usage = `kiozc-agent %s -- turns this computer into a zc8 player (TVs and videowalls)

  kiozc-agent install --api URL [options]   install for this user and start (also: update)
  kiozc-agent run [--log FILE]              run in the foreground
  kiozc-agent status                        settings, pairing, service state
  kiozc-agent uninstall [--purge]           stop and remove (--purge: also unpair, delete settings)
  kiozc-agent version

install options:
  --api URL          the platform (e.g. https://zc8.example.com)
  --web URL          where /d lives, if not the same origin
  --browser PATH     a Chromium-family browser (default: Chromium, Chrome or Edge, found)
  --monitors LIST    "1920x1080+0+0,1920x1080+1920+0" when detection can't tell
every command takes --state-dir DIR (default %s)
`

func main() {
	agent.AttachParentConsole()
	cmd := "run"
	args := os.Args[1:]
	if len(args) > 0 && args[0] != "" && args[0][0] != '-' {
		cmd, args = args[0], args[1:]
	}
	fs := flag.NewFlagSet(cmd, flag.ExitOnError)
	fs.Usage = func() { fmt.Fprintf(os.Stderr, usage, agent.Version, agent.DefaultStateDir()) }
	stateDir := fs.String("state-dir", agent.DefaultStateDir(), "")
	switch cmd {
	case "install":
		api := fs.String("api", "", "")
		web := fs.String("web", "", "")
		browser := fs.String("browser", "", "")
		monitors := fs.String("monitors", "", "")
		_ = fs.Parse(args)
		err := agent.Install(agent.InstallOptions{StateDir: *stateDir, Settings: map[string]string{"api_url": *api, "web_url": *web, "browser": *browser, "monitors": *monitors}})
		if err != nil {
			log.Fatalf("install: %v", err)
		}
		fmt.Printf("kiozc-agent %s installed: %s\nsettings: %s\nservice: %s\nThe screen shows a pairing code: scan its QR or enter it in zc8 → Displays → Pair a player.\n",
			agent.Version, agent.InstalledBinary(), agent.ConfigPath(*stateDir), agent.ServiceStatus())
	case "uninstall":
		purge := fs.Bool("purge", false, "")
		_ = fs.Parse(args)
		if err := agent.Uninstall(*stateDir, *purge); err != nil {
			log.Fatalf("uninstall: %v", err)
		}
		fmt.Println("kiozc-agent removed" + map[bool]string{true: " (unpaired, settings deleted)", false: " (settings and pairing kept in " + *stateDir + ")"}[*purge])
	case "status":
		_ = fs.Parse(args)
		_ = agent.LoadConfig(*stateDir)
		_, err := os.Stat(filepath.Join(*stateDir, "token"))
		fmt.Printf("kiozc-agent %s\nstate:    %s\napi:      %s\npaired:   %v\nbrowser:  %s\nmonitors: %d detected\nservice:  %s\n",
			agent.Version, *stateDir, orNone(agent.Setting("api_url")), err == nil, orNone(firstNonEmpty(agent.Setting("browser"), agent.FindBrowser())), len(agent.DetectMonitors()), agent.ServiceStatus())
	case "version":
		fmt.Println(agent.Version)
	case "run":
		logFile := fs.String("log", "", "")
		_ = fs.Parse(args)
		run(*stateDir, *logFile)
	case "help", "-h", "--help":
		fs.Usage()
	default:
		fs.Usage()
		os.Exit(2)
	}
}

func run(stateDir, logFile string) {
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		log.Fatal(err)
	}
	if logFile != "" {
		if f, err := agent.OpenLogFile(logFile, 5<<20); err == nil {
			log.SetOutput(io.MultiWriter(f, os.Stderr))
		} else {
			log.Printf("log file: %v", err)
		}
	}
	if err := agent.LoadConfig(stateDir); err != nil {
		log.Fatalf("%s: %v", agent.ConfigPath(stateDir), err)
	}
	api := agent.Setting("api_url")
	if api == "" {
		log.Fatalf("no platform address: kiozc-agent install --api https://zc8.example.com (or KIOZC_API_URL)")
	}
	// D97: an update that never reached the platform (no heartbeat in 3 starts) is undone before anything else
	updater := agent.NewUpdater(stateDir, api)
	if updater != nil && updater.Guard() {
		agent.RestartForUpdate()
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	a := &agent.Agent{API: agent.API{Base: api}, WebURL: agent.Setting("web_url"), StateDir: stateDir, Wall: agent.NewWall(agent.NewBrowser(), stateDir), System: agent.NewSystem(), Updater: updater}
	go a.AutoUpdate(ctx)
	log.Printf("kiozc-agent %s -> %s (state %s)", agent.Version, api, stateDir)
	err := a.Run(ctx)
	a.Wall.Stop()
	if err != nil && ctx.Err() == nil {
		log.Fatal(err)
	}
}

func orNone(s string) string {
	if s == "" {
		return "(none)"
	}
	return s
}

func firstNonEmpty(a, b string) string {
	if a != "" {
		return a
	}
	return b
}
