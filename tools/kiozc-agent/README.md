# kiozc-agent

Runs on the **player**, the computer behind one TV or a whole videowall: a Raspberry Pi, a mini-PC,
a Mac mini or a Windows PC (DECISIONS.md D34, D49). It turns that computer into a zc8 player with
no keyboard work. It's one Go binary with no dependencies.

| | |
|---|---|
| Pairing | With no token yet, it opens the browser full-screen on zc8's pairing page: a 6-digit code and a **QR**. Scan the QR with a phone (zc8 opens, signed in, code filled), or type the code in **zc8 → Displays → Pair a player**. It reports the monitors it found, so each becomes a **screen** on the player's wall, already in place and shape. |
| Screens | One kiosk window per screen, each on its monitor (own browser profile, so it can be placed), at `/d/{screen}`. Change the wall in zc8 (move, add, remove, re-assign content) and the windows follow within seconds. |
| Heartbeat | Every 15 s over NATS: version, uptimes, memory, disk, CPU temperature (Pi), browser windows, **monitors** (the "physical output" choices in zc8). |
| Commands | Reload (also re-detects monitors), Screen on/off, Screenshot, Reboot, from the Displays app. |

## Install

Set up the computer to **log in automatically** to a regular (non-admin) account and not to lock
or sleep the screen. The agent runs in that account's desktop session: windows can only be shown
there. Then, as that user (not root / not as administrator):

```sh
kiozc-agent install --api https://zc8.example.com
```

That copies the binary to a fixed place, saves the settings, registers it to start with the
session and starts it; the screen shows the pairing code. Running `install` from a newer binary
**updates** it, keeping its settings and pairing. `kiozc-agent status` shows the settings, whether
it's paired, the browser and monitors found, and the service state. `kiozc-agent uninstall` removes
it; `--purge` also unpairs it and deletes its settings.

**Quickest (D97):** the platform serves an install script that picks the build for this computer,
checks its SHA-256 against the signed release and runs `install`:

```sh
curl -fsSL https://zc8.example.com/api/install/kiozc-agent.sh | sh                 # Linux, macOS
irm https://zc8.example.com/api/install/kiozc-agent.ps1 | iex                     # Windows PowerShell
```

Or download the build for the computer from `dist/` (`./build.sh` builds them all):

| Computer | File | Starts as | Logs |
|---|---|---|---|
| Raspberry Pi 3B+ (32-bit OS) | `linux-armv7` | systemd **user** unit `~/.config/systemd/user/kiozc-agent.service`, linger on | `journalctl --user -u kiozc-agent -f` |
| Raspberry Pi 4/5, Linux arm64 | `linux-arm64` | same | same |
| Linux mini-PC | `linux-amd64` | same | same |
| Mac (Apple silicon / Intel) | `darwin-arm64` / `darwin-amd64` | launchd **agent** `~/Library/LaunchAgents/io.zc8.kiozc-agent.plist` | `~/Library/Application Support/kiozc-agent/agent.log` |
| Windows 10/11 | `windows-amd64.exe` / `windows-arm64.exe` | **Task Scheduler** task `kiozc-agent`: at this user's logon, restarted if it stops, no console window | `%LOCALAPPDATA%\kiozc-agent\agent.log` |

**Why not a system service** (systemd system unit, launchd daemon, Windows service): those run
outside any user session (on Windows in "session 0"), where there is no desktop to put the kiosk
windows on. Each OS's per-user startup mechanism starts the agent with the session and restarts it
if it stops, which gives the same result.

### Per OS

**Raspberry Pi OS / Linux**

```sh
sudo apt install -y chromium-browser cec-utils x11-xserver-utils scrot   # Wayland: wlr-randr grim
sudo raspi-config        # System Options > Boot / Auto Login > Desktop Autologin
chmod +x kiozc-agent-*-linux-arm64 && ./kiozc-agent-*-linux-arm64 install --api https://zc8.example.com
# Reboot from zc8: allow it without a password
echo "$USER ALL=(root) NOPASSWD: /sbin/reboot" | sudo tee /etc/sudoers.d/kiozc-agent
```

**Several monitors need an X11 session** (Raspberry Pi OS: `sudo raspi-config` → Advanced Options
→ Wayland → X11), because Wayland compositors decide where windows go. One monitor works either way.

**macOS**: System Settings → Users & Groups → automatic login; Lock Screen → never; install Chrome
or Chromium. Then:

```sh
chmod +x kiozc-agent-*-darwin-arm64 && ./kiozc-agent-*-darwin-arm64 install --api https://zc8.example.com
```

Screenshots need **Screen Recording** permission for `kiozc-agent` (System Settings → Privacy &
Security; macOS asks on the first screenshot). Reboot from zc8 needs
`echo "$USER ALL=(root) NOPASSWD: /sbin/shutdown" | sudo tee /etc/sudoers.d/kiozc-agent`. The
binary isn't signed yet: `install` removes the download quarantine flag from its own copy.

**Windows**: Settings → Accounts → sign-in options (automatic sign-in: Sysinternals Autologon, or
the `netplwiz` checkbox); Power → screen never off. Edge is already installed (Chrome is used
if present). In PowerShell or cmd, as that user:

```powershell
.\kiozc-agent-0.3.0-windows-amd64.exe install --api https://zc8.example.com
```

SmartScreen may warn about the unsigned download (More info → Run anyway). Screen on/off and
screenshots are built in; reboot uses `shutdown /r`.

### Turned monitors

For a monitor mounted on its side, rotate it in the OS (`xrandr --output HDMI-2 --rotate left`,
Display settings on macOS / Windows) and set the screen to Portrait in zc8. Or leave the OS alone and
set the screen's *content rotation* to 90°.

### Takeover (0.4.0)

Displays › Players › "Show on the screens" puts one URL (a live stream, an event page) on every screen of
every player -- or of one -- until "Back to normal". It is part of the player's state, not a one-off
command: the agent opens the URL in each of its windows (same monitor, full screen) and keeps it across
restarts and reconnects until the platform clears it; then the windows go back to their screens. The
heartbeat reports `takeover: true` meanwhile. Players without the agent (only a browser on `/d`) show the
URL inside the page, checked every minute (some sites refuse to be embedded).

## Browser

Chromium-family only: Chromium, then Chrome, then Edge (and Brave) are found automatically, or
pass `--browser`. Kiosk mode, one profile per window (so each window can be placed on its own
monitor), hardware video decoding and autoplay are what a videowall needs. Firefox can't keep
several kiosk windows on chosen monitors reliably.

## Settings

Environment variables `KIOZC_*` override `config.json` in the state directory (written by
`install`; the 0.2 names `ZC8_*` still work). State directory: `~/.local/state/kiozc-agent` (Linux),
`~/Library/Application Support/kiozc-agent` (macOS), `%LOCALAPPDATA%\kiozc-agent` (Windows), or
`--state-dir` / `KIOZC_STATE_DIR`. It holds the token (0600), the config, the browser profiles and the logs.

| config.json / env | Default |
|---|---|
| `api_url` / `KIOZC_API_URL` | required: the platform, e.g. `https://zc8.example.com` |
| `web_url` / `KIOZC_WEB_URL` | `api_url` (where `/d` lives; the edge serves both on one origin) |
| `monitors` / `KIOZC_MONITORS` | detected (wlr-randr / xrandr, NSScreen, EnumDisplayMonitors); e.g. `1920x1080+0+0,1920x1080+1920+0` |
| `browser`, `browser_args` | found automatically, see above |
| `no_browser=1` | no browser (testing) |
| `screen_on_cmd` / `screen_off_cmd` | Linux: HDMI-CEC via `cec-client`; macOS: `caffeinate -u` / `pmset displaysleepnow`; Windows: built in |
| `screenshot_cmd` | Linux: `grim`, `scrot` or `import` (image on stdout); macOS: `screencapture`; Windows: PowerShell. `{out}` = a file to write instead |
| `reboot_cmd` | Linux `sudo -n /sbin/reboot`, macOS `sudo -n /sbin/shutdown -r now`, Windows `shutdown /r /t 0` |
| `release_keys` | built in (`ZC_RELEASE_KEYS` at build time): the release public keys self-update trusts; none = self-update off |
| `channel` | `stable` (or `beta`) |
| `auto_update=true` | check for a newer signed release every 6 hours (default: only when zc8 sends **Update agent**) |

Commands run with `/bin/sh -c` (Linux, macOS) or PowerShell (Windows).

The platform side needs `NATS_DISPLAY_URL` on apps/api (a `nats://` or `wss://` address the agents
can reach) and services/nats-auth with `SK_SERVICE`. Without NATS the agent still pairs and keeps
the kiosk running, and checks again every 5 minutes.

## Build

```sh
./build.sh            # dist/kiozc-agent-{version}-{os}-{arch}[.exe] + SHA256SUMS
go test ./...
```

`ZC_RELEASE_KEYS=<pub>,<pub> ./build.sh 0.5.0` builds the keys in and writes `dist/binaries-0.5.0.json`, the
`binaries` entry of the signed zc8 release manifest (`tools/zc-release sign`). Upload the `dist/` files where the
platform setting `agents.releaseBaseUrl` points (file URLs in the manifest are relative to it, `kiozc-agent/...`),
and the release envelope in /admin › Sites › Releases.

## Updates (D97)

The agent updates itself from the signed zc8 releases: **Kiosk › Update agent** (the `update` command), or every
6 hours with `auto_update=true`. It asks zc8 for the newest release on its channel, opens it with **its own**
release keys (the platform can't make it run anything unsigned), downloads the binary through the API, checks the
SHA-256 in the signed manifest, keeps the previous binary (`.prev`) and exits with code 75 so its service starts
the new one. A new version that doesn't send a heartbeat within 3 starts is put back by itself. Only the installed
copy updates itself; a download run by hand is updated with `install`.

Not yet: signed/notarized binaries (Apple Developer ID, Windows Authenticode) and `.deb`/`.pkg`/`.msi` packages.
